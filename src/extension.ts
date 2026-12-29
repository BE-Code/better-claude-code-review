import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as vscode from 'vscode';
import { initLog, log } from './controller/log';
import { ReviewController } from './controller/reviewController';
import { Capabilities, probeCapabilities } from './proposed/capabilities';
import { InsetReviewRenderer } from './proposed/insetRenderer';
import { registerQuickDiff } from './proposed/quickDiff';
import { BashTooManyEvent, HookConfig, Store } from './store/store';
import { BASELINE_SCHEME, BaselineContentProvider, baselineUri } from './ui/baselineProvider';
import { ReviewCodeLensProvider } from './ui/codeLens';
import { registerCommands } from './ui/commands';
import { ReviewDecorations } from './ui/decorations';
import { DeletedLinesRenderer, StableDeletedLinesRenderer } from './ui/deletedLines';
import { ReviewStatusBar } from './ui/statusBar';
import { ReviewTreeProvider } from './ui/treeView';
import { Updates, registerUpdates, updateDiagnostics } from './update/updates';

const PROPOSED_WARNING_KEY = 'claudeReview.proposedWarningSession';

/** Returned from activate for integration tests. Not a stable API. */
export interface ClaudeReviewTestApi {
  controller: ReviewController;
  caps: Capabilities;
  /** Set when changes are drawn as insets (toolbar and removed lines) instead of CodeLens. */
  insets?: InsetReviewRenderer;
  tree: ReviewTreeProvider;
  /** Warnings shown about Claude's commands, most recent last. */
  bashWarnings: string[];
  /** Update checks. Tests replace `updates.checker.deps.ui` and call `updates.checker.check()`. */
  updates: Updates;
}

export function activate(context: vscode.ExtensionContext): ClaudeReviewTestApi {
  context.subscriptions.push(initLog());
  const caps = probeCapabilities();
  log.info(`Capabilities: ${JSON.stringify(caps)}`);
  void vscode.commands.executeCommand('setContext', 'claudeReview.proposedEnabled', caps.contentMenu);

  const config = () => vscode.workspace.getConfiguration('claudeReview');
  const store = new Store();
  const bashWarnings: string[] = [];
  const controller = new ReviewController(store, {
    saveBeforeClaudeEdits: () => config().get<boolean>('saveBeforeClaudeEdits', false),
    onBashTooMany: (ev) => {
      const message = bashTooManyMessage(ev);
      bashWarnings.push(message);
      if (bashWarnings.length > 20) bashWarnings.shift();
      void showBashTooMany(message, ev);
    },
  });
  context.subscriptions.push(controller);

  // The hook cannot read VS Code settings, so copy the Bash ones to its config file.
  const writeHookConfig = () => {
    try {
      if (store.writeConfig(hookConfig(config()))) log.info(`Wrote ${store.configFile}`);
    } catch (err) {
      log.error(`Could not write ${store.configFile}`, err);
    }
  };
  writeHookConfig();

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
      if (e.affectsConfiguration('claudeReview.captureBashEdits') || e.affectsConfiguration('claudeReview.maxBashFiles')) {
        writeHookConfig();
      }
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

  registerCommands(context, controller, () => diagnosticsText(context, caps, controller, useInsets, updates));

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

  // Checks GitHub for a newer release on startup and hourly (installed extension only).
  const updates = registerUpdates(context);

  if (!caps.proposed) void warnProposedOnce(context);
  return { controller, caps, insets, tree, bashWarnings, updates };
}

/** The Bash settings for the hook, from VS Code's. */
function hookConfig(c: vscode.WorkspaceConfiguration): HookConfig {
  const enabled = c.get<boolean>('captureBashEdits', true) !== false;
  const raw = Math.floor(Number(c.get<number>('maxBashFiles', 100)));
  return { bash: { enabled, maxFiles: Number.isFinite(raw) && raw >= 1 ? raw : 100 } };
}

function bashTooManyMessage(ev: BashTooManyEvent): string {
  return `Claude's command changed ${ev.count} files. They were not added to the review.`;
}

async function showBashTooMany(message: string, ev: BashTooManyEvent): Promise<void> {
  const choice = await vscode.window.showWarningMessage(message, 'Show Command');
  if (choice === 'Show Command') {
    await vscode.window.showInformationMessage("Claude's command", {
      modal: true,
      detail: `${ev.command ?? '(unknown)'}\n\nIn ${ev.repoRoot}. Files that were already under review were updated. The limit is the setting Claude Review: Max Bash Files.`,
    });
  }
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
  updates: Updates,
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
    ...bashDiagnostics(controller),
    ...updateDiagnostics(context, updates.checker),
    `Tracked files in this window: ${tracked.length} (${pending.length} with changes to review)`,
    ...tracked.map((t) => {
      const n = t.model.hunks.length;
      const flags = [!t.record.existed && 'new', t.missing && 'missing', t.pendingPreAt && 'claude-editing'].filter(Boolean);
      return `  ${controller.displayPath(t)}: ${n} hunk${n === 1 ? '' : 's'}${flags.length ? ` [${flags.join(', ')}]` : ''}`;
    }),
  ];
  return lines.join('\n');
}

/** Bash capture: settings, whether each workspace root is in a Git repository, open Bash windows, recent snapshot timings. */
function bashDiagnostics(controller: ReviewController): string[] {
  const c = hookConfig(vscode.workspace.getConfiguration('claudeReview')).bash;
  const lines = [`Capture Claude's terminal commands: ${c.enabled} (at most ${c.maxFiles} files per command)`];
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme !== 'file') continue;
    let repo: string;
    try {
      const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: f.uri.fsPath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }).trim();
      repo = `in the Git repository ${top}`;
    } catch {
      repo = 'not in a Git repository: changes from Claude\'s terminal commands are not captured';
    }
    lines.push(`  ${f.name}: ${repo}`);
  }
  const windows = controller.openBashWindows();
  lines.push(`Claude commands running now: ${windows.length}`);
  for (const w of windows) lines.push(`  ${w.toolUseId} in ${w.repoRoot}, for ${Math.round((Date.now() - w.openedAt) / 1000)} s`);
  const timings = recentSnapshotLines(controller.store.hookLog, 6);
  lines.push(`Recent command snapshots (from ${controller.store.hookLog}): ${timings.length ? '' : 'none'}`);
  for (const l of timings) lines.push(`  ${l}`);
  return lines;
}

/** The last `n` Bash lines of the hook log, read from its last 64 KB. */
function recentSnapshotLines(file: string, n: number): string[] {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf
        .toString('utf8')
        .split('\n')
        .filter((l) => / bash \S+ (pre|post): /.test(l))
        .slice(-n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}
