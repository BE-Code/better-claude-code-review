import * as vscode from 'vscode';
import { initLog, log } from './controller/log';
import { ReviewController } from './controller/reviewController';
import { Capabilities, probeCapabilities } from './proposed/capabilities';
import { InsetReviewRenderer } from './proposed/insetRenderer';
import { registerQuickDiff } from './proposed/quickDiff';
import { Store } from './store/store';
import { BASELINE_SCHEME, BaselineContentProvider, baselineUri } from './ui/baselineProvider';
import { ReviewCodeLensProvider } from './ui/codeLens';
import { registerCommands } from './ui/commands';
import { ReviewDecorations } from './ui/decorations';
import { DeletedLinesRenderer, StableDeletedLinesRenderer } from './ui/deletedLines';
import { ReviewStatusBar } from './ui/statusBar';
import { ReviewTreeProvider } from './ui/treeView';

const PROPOSED_WARNING_KEY = 'claudeReview.proposedWarningSession';

/** Returned from activate for integration tests. Not a stable API. */
export interface ClaudeReviewTestApi {
  controller: ReviewController;
  caps: Capabilities;
  /** Set when changes are drawn as insets (toolbar and removed lines) instead of CodeLens. */
  insets?: InsetReviewRenderer;
}

export function activate(context: vscode.ExtensionContext): ClaudeReviewTestApi {
  context.subscriptions.push(initLog());
  const caps = probeCapabilities();
  log.info(`Capabilities: ${JSON.stringify(caps)}`);
  void vscode.commands.executeCommand('setContext', 'claudeReview.proposedEnabled', caps.contentMenu);

  const config = () => vscode.workspace.getConfiguration('claudeReview');
  const store = new Store();
  const controller = new ReviewController(store, {
    saveBeforeClaudeEdits: () => config().get<boolean>('saveBeforeClaudeEdits', false),
  });
  context.subscriptions.push(controller);

  // Baseline documents for Open Diff and quick diff.
  const baselines = new BaselineContentProvider(controller);
  context.subscriptions.push(baselines, vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselines));

  // Insets (a toolbar and the removed lines above each change) when the
  // proposal works and the setting allows; else CodeLens, hover and ghost text.
  const useInsets = caps.insets && config().get<boolean>('useInsets', true);
  let deleted: DeletedLinesRenderer;
  let insets: InsetReviewRenderer | undefined;
  if (useInsets) {
    insets = new InsetReviewRenderer(async (editor, action, hunk, pos) => {
      const uri = editor.document.uri.toString();
      if (action === 'keep' || action === 'undo') {
        const cmd = action === 'keep' ? 'claudeReview.acceptChange' : 'claudeReview.rejectChange';
        await vscode.commands.executeCommand(cmd, uri, ReviewController.locator(hunk));
      } else {
        const step = action === 'next' ? 1 : -1;
        await vscode.commands.executeCommand('claudeReview.goToChange', uri, (pos.index + step + pos.total) % pos.total);
      }
      // A click leaves keyboard focus in the webview; give it back to the
      // editor so the review keys work. Not if the editor went away (Undo of a
      // file Claude created deletes it).
      if (vscode.window.visibleTextEditors.includes(editor)) {
        await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
      }
    });
    const renderer = insets;
    context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => renderer.pruneHidden()));
    deleted = insets;
  } else {
    deleted = new StableDeletedLinesRenderer();
  }
  context.subscriptions.push(deleted);
  const decorations = new ReviewDecorations(controller, deleted);
  context.subscriptions.push(decorations);

  // The inset toolbar replaces the CodeLens line; showing both would repeat every button.
  if (!useInsets) {
    const codeLens = new ReviewCodeLensProvider(controller);
    context.subscriptions.push(codeLens, vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLens));
  }

  context.subscriptions.push(new ReviewStatusBar(controller));

  const tree = new ReviewTreeProvider(controller);
  context.subscriptions.push(tree, vscode.window.createTreeView('claudeReview.files', { treeDataProvider: tree }));

  // Optional quick diff, behind a setting, off by default.
  let quickDiff: vscode.Disposable | undefined;
  const updateQuickDiff = () => {
    const want = caps.quickDiff && config().get<boolean>('useQuickDiff', false);
    if (want && !quickDiff) {
      try {
        quickDiff = registerQuickDiff((uri) => {
          const t = controller.getForUri(uri);
          // Keep serving the baseline once resolved (it then equals the file):
          // returning nothing leaves VS Code holding a stale original model.
          return t ? baselineUri(t) : undefined;
        });
      } catch (err) {
        log.error('Could not register the quick diff provider', err);
      }
    } else if (!want && quickDiff) {
      quickDiff.dispose();
      quickDiff = undefined;
    }
  };
  updateQuickDiff();
  context.subscriptions.push(
    { dispose: () => quickDiff?.dispose() },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeReview.useQuickDiff')) updateQuickDiff();
      // Inset heights are in pixels, worked out from the editor font.
      if (['editor.fontSize', 'editor.lineHeight', 'editor.tabSize'].some((k) => e.affectsConfiguration(k))) {
        decorations.renderAll();
      }
      if (e.affectsConfiguration('claudeReview.useInsets')) {
        void vscode.window
          .showInformationMessage('Claude Review: reload the window to switch how deleted lines are shown.', 'Reload Window')
          .then((c) => c && vscode.commands.executeCommand('workbench.action.reloadWindow'));
      }
    }),
  );

  registerCommands(context, controller, () => diagnosticsText(context, caps, controller, useInsets));

  // Context keys for menus and keybindings.
  const updateContext = () => {
    const list = controller.reviewList();
    const editor = vscode.window.activeTextEditor;
    const t = editor ? controller.getForDocument(editor.document) : undefined;
    void vscode.commands.executeCommand('setContext', 'claudeReview.fileHasHunks', !!t && list.includes(t));
    void vscode.commands.executeCommand('setContext', 'claudeReview.anyPending', list.length > 0);
    void vscode.commands.executeCommand('setContext', 'claudeReview.multipleFiles', list.length > 1);
    void vscode.commands.executeCommand('setContext', 'claudeReview.pendingPaths', controller.pendingPaths());
  };
  context.subscriptions.push(
    controller.onDidChange(updateContext),
    vscode.window.onDidChangeActiveTextEditor(updateContext),
  );

  controller.start();
  updateContext();
  decorations.renderAll();

  if (!caps.proposed) void warnProposedOnce(context);
  return { controller, caps, insets };
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}

/**
 * One notification per VS Code session when proposed APIs are blocked.
 * vscode.env.sessionId differs per window and per reload; every extension
 * host of one VS Code run shares a parent process, so its id marks the run.
 */
async function warnProposedOnce(context: vscode.ExtensionContext): Promise<void> {
  const run = `${process.ppid}`;
  if (context.globalState.get<string>(PROPOSED_WARNING_KEY) === run) return;
  await context.globalState.update(PROPOSED_WARNING_KEY, run);
  const choice = await vscode.window.showInformationMessage(
    'Inline deleted lines are off. Run the installer or add this extension to argv.json, then restart VS Code.',
    'Open argv.json',
  );
  if (choice === 'Open argv.json') {
    await vscode.commands.executeCommand('workbench.action.configureRuntimeArguments');
  }
}

function diagnosticsText(
  context: vscode.ExtensionContext,
  caps: Capabilities,
  controller: ReviewController,
  useInsets: boolean,
): string {
  const tracked = controller.allTracked();
  const pending = controller.reviewList();
  const lines = [
    '--- Claude Review diagnostics ---',
    `VS Code: ${vscode.version} (${vscode.env.appName})`,
    `Extension: ${context.extension.id} ${context.extension.packageJSON.version}`,
    `Proposed APIs enabled: ${caps.proposed}${caps.probeError ? ` (${caps.probeError})` : ''}`,
    `  editorInsets: ${caps.insets} (in use: ${useInsets})`,
    `  contribEditorContentMenu: ${caps.contentMenu}`,
    `  quickDiffProvider: ${caps.quickDiff} (setting: ${vscode.workspace.getConfiguration('claudeReview').get('useQuickDiff')})`,
    `Store: ${controller.store.root}`,
    `Workspace roots: ${controller.workspaceRootCount}`,
    `Tracked files in this window: ${tracked.length} (${pending.length} with changes to review)`,
    ...tracked.map((t) => {
      const n = t.model.hunks.length;
      const flags = [!t.record.existed && 'new', t.missing && 'missing', t.pendingPreAt && 'claude-editing'].filter(Boolean);
      return `  ${controller.displayPath(t)}: ${n} hunk${n === 1 ? '' : 's'}${flags.length ? ` [${flags.join(', ')}]` : ''}`;
    }),
  ];
  return lines.join('\n');
}
