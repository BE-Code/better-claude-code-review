import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Hunk } from '../model/hunks';
import { DeletedLinesRenderer } from '../ui/deletedLines';
import { InsetPosition, insetHtml } from './insetHtml';

/**
 * Added to a hunk's first current line to get the `line` passed to
 * createWebviewTextEditorInset.
 *
 * VS Code 1.151 turns `line` into a view zone with afterLineNumber = line + 1
 * (1-based), so the inset sits *below* zero-based line `line`. The toolbar and
 * removed lines belong *above* the hunk's first current line, hence -1. For a
 * hunk at the top of the file that gives -1, which becomes afterLineNumber 0:
 * above the first line. Read from the extension host and workbench sources.
 */
export const INSET_LINE_OFFSET = -1;

/** Wait this long after the last change before moving insets. */
const RECREATE_DEBOUNCE_MS = 150;

export type InsetAction = 'keep' | 'undo' | 'prev' | 'next';
const ACTIONS: readonly string[] = ['keep', 'undo', 'prev', 'next'] satisfies InsetAction[];

/**
 * What a toolbar button asks for. `hunk`, `index` and `total` are as of the
 * last render, which is what the user saw when they clicked.
 */
export type InsetActionHandler = (
  editor: vscode.TextEditor,
  action: InsetAction,
  hunk: Hunk,
  pos: InsetPosition,
) => void | Promise<void>;

interface Entry {
  inset: vscode.WebviewEditorInset;
  line: number;
  height: number;
  /** Updated on every render: a Keep above this change moves its baseStart without moving the inset. */
  hunk: Hunk;
  pos: InsetPosition;
  /** Where the webview measured the visible area to end, once it has. */
  layout?: InsetLayout;
}

/** Inset width and the x where its visible part ends, in pixels, as the webview measured them. */
export interface InsetLayout {
  width: number;
  right: number;
}

/** One inset, as integration tests see it. */
export interface InsetInfo {
  line: number;
  height: number;
  removed: number;
  pos: InsetPosition;
  layout?: InsetLayout;
}

/**
 * Draws one editor inset (proposed API `editorInsets`) above every change: a
 * toolbar with Keep, Undo, previous and next change and "2 of 5", and below
 * it the lines the change removed, if any. When this renderer is in use it
 * replaces the CodeLens.
 *
 * VS Code disposes an inset when its editor is hidden, and an inset's line and
 * height are fixed when it is created. So insets are keyed by line and
 * content: after a change, insets whose line or content changed are disposed
 * and created again, and every render rebuilds what is missing (including
 * insets VS Code disposed). The "2 of 5" count changes often (every Keep or
 * Undo), so it is sent to the existing webview as a message instead.
 */
export class InsetReviewRenderer implements DeletedLinesRenderer {
  private readonly editors = new Map<vscode.TextEditor, Map<string, Entry>>();
  private readonly timers = new Map<vscode.TextEditor, NodeJS.Timeout>();
  private readonly pending = new Map<vscode.TextEditor, readonly Hunk[]>();

  constructor(private readonly onAction: InsetActionHandler) {}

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

    const wanted = new Map<string, { h: Hunk; pos: InsetPosition }>();
    hunks.forEach((h, index) => {
      const key = `${h.curStart}:${lineHeight}:${tabSize}:${digest(h.removed)}`;
      wanted.set(key, { h, pos: { index, total: hunks.length } });
    });
    for (const [key, entry] of entries) {
      if (!wanted.has(key)) {
        entries.delete(key);
        entry.inset.dispose();
      }
    }
    for (const [key, w] of wanted) {
      const entry = entries.get(key);
      if (entry) {
        entry.hunk = w.h;
        if (entry.pos.index !== w.pos.index || entry.pos.total !== w.pos.total) {
          entry.pos = w.pos;
          void entry.inset.webview.postMessage({ type: 'pos', ...w.pos });
        }
        continue;
      }
      const line = w.h.curStart + INSET_LINE_OFFSET;
      const height = w.h.removed.length + 1;
      let inset: vscode.WebviewEditorInset;
      try {
        inset = vscode.window.createWebviewTextEditorInset(editor, line, height, {
          enableScripts: true,
          localResourceRoots: [],
        });
      } catch {
        // The editor went away between scheduling and drawing.
        return;
      }
      const created: Entry = { inset, line, height, hunk: w.h, pos: w.pos };
      const map = entries;
      inset.onDidDispose(() => {
        if (map.get(key)?.inset === inset) map.delete(key);
      });
      inset.webview.onDidReceiveMessage((msg: { action?: string; width?: unknown; right?: unknown }) => {
        if (msg?.action === 'layout') {
          if (typeof msg.width === 'number' && typeof msg.right === 'number') {
            created.layout = { width: msg.width, right: msg.right };
          }
        } else if (msg?.action === 'ready') {
          // Covers a count that changed while the page was still loading.
          void inset.webview.postMessage({ type: 'pos', ...created.pos });
        } else if (msg?.action && ACTIONS.includes(msg.action)) {
          void this.onAction(editor, msg.action as InsetAction, created.hunk, created.pos);
        }
      });
      inset.webview.html = insetHtml({
        removed: w.h.removed,
        lineHeight,
        tabSize,
        pos: w.pos,
        nonce: crypto.randomBytes(16).toString('base64'),
        mac: process.platform === 'darwin',
      });
      entries.set(key, created);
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

  /** For integration tests: the insets drawn in an editor, top to bottom. */
  describe(editor: vscode.TextEditor): InsetInfo[] {
    return [...(this.editors.get(editor)?.values() ?? [])]
      .map((e) => ({
        line: e.line,
        height: e.height,
        removed: e.hunk.removed.length,
        pos: { ...e.pos },
        layout: e.layout && { ...e.layout },
      }))
      .sort((a, b) => a.line - b.line);
  }

  /** For integration tests: what a click on a toolbar button does. Tests cannot click inside a webview. */
  async click(editor: vscode.TextEditor, index: number, action: InsetAction): Promise<void> {
    const entry = [...(this.editors.get(editor)?.values() ?? [])].find((e) => e.pos.index === index);
    if (!entry) throw new Error(`No inset for change ${index}`);
    await this.onAction(editor, action, entry.hunk, entry.pos);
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
