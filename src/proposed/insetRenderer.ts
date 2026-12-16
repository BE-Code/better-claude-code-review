import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Hunk } from '../model/hunks';
import { lineContent } from '../model/lines';
import { DeletedLinesRenderer } from '../ui/deletedLines';

/**
 * Added to a hunk's first current line to get the `line` passed to
 * createWebviewTextEditorInset.
 *
 * VS Code 1.151 turns `line` into a view zone with afterLineNumber = line + 1
 * (1-based), so the inset sits *below* zero-based line `line`. The removed
 * lines belong *above* the hunk's first current line, hence -1. For a hunk at
 * the top of the file that gives -1, which becomes afterLineNumber 0: above
 * the first line. Read from the extension host and workbench sources; still
 * listed under "things to verify by eye".
 */
export const INSET_LINE_OFFSET = -1;

/** Wait this long after the last change before moving insets. */
const RECREATE_DEBOUNCE_MS = 150;

export type InsetAction = 'keep' | 'undo';

interface Entry {
  inset: vscode.WebviewEditorInset;
  line: number;
}

/**
 * Renders removed lines as editor insets (proposed API `editorInsets`).
 *
 * VS Code disposes an inset when its editor is hidden, and an inset's line is
 * fixed when it is created. So insets are keyed by line and content: after a
 * change, insets whose line moved are disposed and created again, and every
 * render rebuilds what is missing (including insets VS Code disposed).
 */
export class InsetDeletedLinesRenderer implements DeletedLinesRenderer {
  private readonly editors = new Map<vscode.TextEditor, Map<string, Entry>>();
  private readonly timers = new Map<vscode.TextEditor, NodeJS.Timeout>();
  private readonly pending = new Map<vscode.TextEditor, readonly Hunk[]>();

  constructor(private readonly onAction: (editor: vscode.TextEditor, hunk: Hunk, action: InsetAction) => void) {}

  render(editor: vscode.TextEditor, hunks: readonly Hunk[]): void {
    this.pending.set(editor, hunks);
    const existing = this.timers.get(editor);
    if (existing) clearTimeout(existing);
    // The first render for an editor (just shown) happens at once; moves are debounced.
    const delay = this.editors.has(editor) ? RECREATE_DEBOUNCE_MS : 0;
    this.timers.set(
      editor,
      setTimeout(() => {
        this.timers.delete(editor);
        const latest = this.pending.get(editor);
        this.pending.delete(editor);
        if (latest) this.renderNow(editor, latest);
      }, delay),
    );
  }

  private renderNow(editor: vscode.TextEditor, hunks: readonly Hunk[]): void {
    if (!vscode.window.visibleTextEditors.includes(editor)) {
      this.clear(editor);
      return;
    }
    let entries = this.editors.get(editor);
    if (!entries) {
      entries = new Map();
      this.editors.set(editor, entries);
    }
    const config = vscode.workspace.getConfiguration('editor', editor.document);
    const lineHeight = editorLineHeight(config);
    const tabSize = typeof editor.options.tabSize === 'number' ? editor.options.tabSize : 4;

    const wanted = new Map<string, Hunk>();
    for (const h of hunks) {
      if (h.removed.length === 0) continue;
      const key = `${h.curStart}:${lineHeight}:${tabSize}:${digest(h.removed)}`;
      wanted.set(key, h);
    }
    for (const [key, entry] of entries) {
      if (!wanted.has(key)) {
        entries.delete(key);
        entry.inset.dispose();
      }
    }
    for (const [key, h] of wanted) {
      if (entries.has(key)) continue;
      const line = h.curStart + INSET_LINE_OFFSET;
      let inset: vscode.WebviewEditorInset;
      try {
        inset = vscode.window.createWebviewTextEditorInset(editor, line, h.removed.length, {
          enableScripts: true,
          localResourceRoots: [],
        });
      } catch {
        // The editor went away between scheduling and drawing.
        return;
      }
      const map = entries;
      inset.onDidDispose(() => {
        if (map.get(key)?.inset === inset) map.delete(key);
      });
      inset.webview.onDidReceiveMessage((msg: { action?: string }) => {
        if (msg?.action === 'keep' || msg?.action === 'undo') this.onAction(editor, h, msg.action);
      });
      inset.webview.html = insetHtml(h, lineHeight, tabSize);
      entries.set(key, { inset, line });
    }
  }

  clear(editor: vscode.TextEditor): void {
    const t = this.timers.get(editor);
    if (t) clearTimeout(t);
    this.timers.delete(editor);
    this.pending.delete(editor);
    const entries = this.editors.get(editor);
    if (!entries) return;
    this.editors.delete(editor);
    for (const e of entries.values()) e.inset.dispose();
  }

  /**
   * Forget editors that are no longer visible. VS Code has already disposed
   * their insets; disposing them again only makes the workbench log
   * "Unknown inset".
   */
  pruneHidden(): void {
    const visible = new Set(vscode.window.visibleTextEditors);
    for (const editor of [...this.editors.keys()]) {
      if (visible.has(editor)) continue;
      const t = this.timers.get(editor);
      if (t) clearTimeout(t);
      this.timers.delete(editor);
      this.pending.delete(editor);
      this.editors.delete(editor);
    }
  }

  dispose(): void {
    for (const editor of [...this.editors.keys()]) this.clear(editor);
  }
}

function digest(lines: readonly string[]): string {
  return crypto.createHash('sha1').update(lines.join('')).digest('hex').slice(0, 16);
}

/** The editor's line height in pixels, computed the way VS Code does. */
export function editorLineHeight(config: vscode.WorkspaceConfiguration): number {
  const fontSize = config.get<number>('fontSize', 14);
  const setting = config.get<number>('lineHeight', 0);
  if (setting === 0) {
    const ratio = process.platform === 'darwin' ? 1.5 : 1.35;
    return Math.round(fontSize * ratio);
  }
  if (setting < 8) return Math.round(fontSize * setting);
  return Math.round(setting);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function insetHtml(h: Hunk, lineHeight: number, tabSize: number): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const lines = h.removed.map((l) => `<div class="l">${escapeHtml(lineContent(l)) || ' '}</div>`).join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
html, body { margin: 0; padding: 0; overflow: hidden; background: var(--vscode-editor-background); }
.l {
  white-space: pre; tab-size: ${tabSize};
  font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size);
  font-weight: var(--vscode-editor-font-weight);
  height: ${lineHeight}px; line-height: ${lineHeight}px;
  color: var(--vscode-editor-foreground);
  background: var(--vscode-diffEditor-removedLineBackground);
  text-decoration: line-through; text-decoration-color: var(--vscode-editorGutter-deletedBackground);
}
.bar { position: fixed; top: 0; right: 12px; display: flex; gap: 4px; height: ${lineHeight}px; align-items: center; opacity: 0.85; }
.bar button {
  font: inherit; font-family: var(--vscode-font-family); font-size: 11px; line-height: 1; cursor: pointer;
  padding: 1px 6px; border-radius: 3px; border: 1px solid var(--vscode-button-border, transparent);
  color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground);
}
.bar button:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style></head>
<body>${lines}
<div class="bar"><button data-a="undo" title="Undo this change">Undo</button><button data-a="keep" title="Keep this change">Keep</button></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
for (const b of document.querySelectorAll('button')) b.addEventListener('click', () => vscode.postMessage({ action: b.dataset.a }));
</script>
</body></html>`;
}
