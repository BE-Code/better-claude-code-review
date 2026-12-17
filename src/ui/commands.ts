import * as path from 'path';
import * as vscode from 'vscode';
import { HunkLocator, ReviewController, Tracked } from '../controller/reviewController';
import { log } from '../controller/log';
import { baselineUri, emptyUri, trackedForBaselineUri } from './baselineProvider';

/**
 * Resolve the file a command applies to. Commands are invoked from
 * keybindings (no argument: active editor), menus (a Uri), CodeLens (a URI
 * string) and the tree view (a Tracked).
 */
function resolveTarget(controller: ReviewController, arg: unknown): { t?: Tracked; editor?: vscode.TextEditor } {
  let t: Tracked | undefined;
  if (arg && typeof arg === 'object' && 'key' in arg && typeof (arg as Tracked).key === 'string') {
    t = controller.get((arg as Tracked).key);
  } else if (arg instanceof vscode.Uri) {
    t = trackedForBaselineUri(controller, arg) ?? controller.getForUri(arg);
  } else if (typeof arg === 'string') {
    const uri = vscode.Uri.parse(arg);
    t = trackedForBaselineUri(controller, uri) ?? controller.getForUri(uri);
  }
  if (!t) {
    const active = vscode.window.activeTextEditor;
    if (arg === undefined && active) return { t: controller.getForDocument(active.document), editor: active };
    return {};
  }
  const active = vscode.window.activeTextEditor;
  const editor =
    active && controller.getForDocument(active.document) === t
      ? active
      : vscode.window.visibleTextEditors.find((e) => controller.getForDocument(e.document) === t);
  return { t, editor };
}

export function revealHunk(editor: vscode.TextEditor, t: Tracked, index: number): void {
  const hunks = t.model.exactHunks();
  const h = hunks[index];
  if (!h) return;
  const line = Math.min(h.curStart, editor.document.lineCount - 1);
  const pos = new vscode.Position(line, 0);
  editor.selection = new vscode.Selection(pos, pos);
  // Show a little context above, so the deleted lines and lens are visible too.
  const top = new vscode.Position(Math.max(0, line - 3), 0);
  editor.revealRange(new vscode.Range(top, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

export async function openTracked(controller: ReviewController, t: Tracked, index = 0): Promise<void> {
  if (t.missing) {
    await openDiff(controller, t);
    return;
  }
  const uri = controller.findDocument(t)?.uri ?? t.uri;
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  revealHunk(editor, t, index);
}

async function openDiff(controller: ReviewController, t: Tracked): Promise<void> {
  const right = t.missing ? emptyUri(t) : (controller.findDocument(t)?.uri ?? t.uri);
  await vscode.commands.executeCommand(
    'vscode.diff',
    baselineUri(t),
    right,
    `${path.basename(t.path)} (Claude review: before ↔ now)`,
  );
}

export function registerCommands(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  diagnostics: () => string,
): void {
  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          await fn(...args);
        } catch (err) {
          log.error(`Command ${id} failed`, err);
          void vscode.window.showErrorMessage(`Claude Review: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

  /** The hunk a Keep or Undo applies to: the one passed in, or the one at the cursor. */
  const hunkTarget = (arg: unknown, loc: unknown): { t?: Tracked; index: number } => {
    const { t, editor } = resolveTarget(controller, arg);
    if (!t) return { index: -1 };
    if (loc && typeof loc === 'object') return { t, index: controller.resolveHunk(t, loc as HunkLocator) };
    if (!editor) return { t, index: -1 };
    t.model.refresh();
    return { t, index: t.model.hunkIndexAt(editor.selection.active.line) };
  };

  reg('claudeReview.acceptChange', (arg?: unknown, loc?: unknown) => {
    const { t, index } = hunkTarget(arg, loc);
    if (!t || index < 0) {
      vscode.window.setStatusBarMessage('Claude Review: no change at the cursor', 3000);
      return;
    }
    controller.accept(t, index);
  });

  reg('claudeReview.rejectChange', async (arg?: unknown, loc?: unknown) => {
    const { t, index } = hunkTarget(arg, loc);
    if (!t || index < 0) {
      vscode.window.setStatusBarMessage('Claude Review: no change at the cursor', 3000);
      return;
    }
    const h = t.model.exactHunks()[index];
    await controller.reject(t, ReviewController.locator(h));
  });

  const step = (dir: 1 | -1) => (arg?: unknown) => {
    const { t, editor } = resolveTarget(controller, arg);
    if (!t || !editor) return;
    t.model.refresh();
    const index = t.model.neighbourHunk(editor.selection.active.line, dir);
    if (index >= 0) revealHunk(editor, t, index);
  };
  reg('claudeReview.nextChange', step(1));
  reg('claudeReview.prevChange', step(-1));

  reg('claudeReview.goToChange', async (uri: string, index: number) => {
    const { t, editor } = resolveTarget(controller, uri);
    if (!t) return;
    if (editor) revealHunk(editor, t, index);
    else await openTracked(controller, t, index);
  });

  const stepFile = (dir: 1 | -1) => async (arg?: unknown) => {
    const list = controller.reviewList();
    if (list.length === 0) return;
    const { t } = resolveTarget(controller, arg);
    const at = t ? list.indexOf(t) : -1;
    const next = at < 0 ? (dir === 1 ? 0 : list.length - 1) : (at + dir + list.length) % list.length;
    await openTracked(controller, list[next], 0);
  };
  reg('claudeReview.nextFile', stepFile(1));
  reg('claudeReview.prevFile', stepFile(-1));

  const keepFile = (arg?: unknown) => {
    const { t } = resolveTarget(controller, arg);
    if (t) controller.acceptAll(t);
  };
  const undoFile = async (arg?: unknown) => {
    const { t } = resolveTarget(controller, arg);
    if (t) await controller.rejectAll(t);
  };
  reg('claudeReview.keepFile', keepFile);
  reg('claudeReview.undoFile', undoFile);
  reg('claudeReview.tree.keepFile', keepFile);
  reg('claudeReview.tree.undoFile', undoFile);
  // The floating editor bar's copies have no keybinding: VS Code writes a
  // command's keybinding into a text button's label there.
  reg('claudeReview.toolbar.keepFile', keepFile);
  reg('claudeReview.toolbar.undoFile', undoFile);

  const keepAllFiles = async () => {
    const n = controller.reviewList().length;
    if (n === 0) return;
    await controller.acceptEverything();
    vscode.window.setStatusBarMessage(`Claude Review: kept changes in ${n} file${n === 1 ? '' : 's'}`, 4000);
  };
  reg('claudeReview.keepAllFiles', keepAllFiles);
  // The floating bar on a file with nothing to review. Copies again, as text
  // buttons: the originals have icons, and Next File has a keybinding.
  reg('claudeReview.toolbar.nextFile', stepFile(1));
  reg('claudeReview.toolbar.keepAllFiles', keepAllFiles);

  reg('claudeReview.undoAllFiles', async () => {
    const n = controller.reviewList().length;
    if (n === 0) return;
    const choice = await vscode.window.showWarningMessage(
      `Undo Claude's changes in ${n} file${n === 1 ? '' : 's'}?`,
      { modal: true, detail: 'Each file goes back to how it was before Claude edited it. Files Claude created are deleted after a separate confirmation.' },
      'Undo All',
    );
    if (choice === 'Undo All') await controller.rejectEverything();
  });

  reg('claudeReview.openFile', async (arg?: unknown) => {
    const { t } = resolveTarget(controller, arg);
    if (t) await openTracked(controller, t, 0);
  });

  reg('claudeReview.openDiff', async (arg?: unknown) => {
    const { t } = resolveTarget(controller, arg);
    if (!t) {
      void vscode.window.showInformationMessage('Claude Review: this file has no changes from Claude to review.');
      return;
    }
    await openDiff(controller, t);
  });

  reg('claudeReview.showFileList', async () => {
    await vscode.commands.executeCommand('claudeReview.files.focus');
  });

  reg('claudeReview.showDiagnostics', () => {
    const text = diagnostics();
    for (const line of text.split('\n')) log.info(line);
    log.show();
  });

}
