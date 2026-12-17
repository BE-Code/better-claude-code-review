import { lineContent } from '../model/lines';

/**
 * The HTML of one review inset: a toolbar row (Keep, Undo, previous and next
 * change, "2 of 5") above the lines the change removed, if any.
 *
 * No `vscode` import, so unit tests can check it. The webview talks to the
 * extension with messages: it posts `{ action }` for a click and `ready` once
 * loaded, and receives `{ type: 'pos', index, total }` when the count changes.
 */

export interface InsetPosition {
  /** Zero-based index of this change in the file. */
  index: number;
  /** Number of changes in the file. */
  total: number;
}

export interface InsetHtmlOptions {
  removed: readonly string[];
  /** Indentation of the change's first line, in columns, so the toolbar lines up with the code. */
  indent: number;
  lineHeight: number;
  tabSize: number;
  pos: InsetPosition;
  nonce: string;
  /** Show macOS key names in tooltips. */
  mac: boolean;
}

/** Leading whitespace of a line in columns, with tabs expanded to tab stops. */
export function indentColumns(line: string, tabSize: number): number {
  let col = 0;
  for (const ch of line) {
    if (ch === ' ') col++;
    else if (ch === '\t') col += tabSize - (col % tabSize);
    else break;
  }
  return col;
}

/** Most columns the toolbar is indented, so it stays on screen for deeply nested code. */
export const MAX_TOOLBAR_INDENT = 40;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function positionText(pos: InsetPosition): string {
  return `${pos.index + 1} of ${pos.total}`;
}

// The default keybindings from package.json. A user who rebinds them sees the
// old keys in these tooltips; the extension API cannot read keybindings.
const KEYS = {
  mac: { keep: '⌥⌘Y', undo: '⌥⌘N', prev: '⇧⌥F5', next: '⌥F5' },
  other: { keep: 'Alt+Y', undo: 'Alt+N', prev: 'Shift+Alt+F5', next: 'Alt+F5' },
};

// Small stroke icons in the style of VS Code's codicons. The codicon font is
// not available inside a webview without shipping it.
const icon = (body: string) =>
  `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS = {
  keep: icon('<path d="M3 8.5l3.2 3.2L13 4.8"/>'),
  undo: icon('<path d="M5.5 3.5 2.5 6.5l3 3"/><path d="M2.5 6.5h7a3.5 3.5 0 0 1 0 7H7"/>'),
  prev: icon('<path d="M4 10l4-4 4 4"/>'),
  next: icon('<path d="M4 6l4 4 4-4"/>'),
};

export function insetHtml(o: InsetHtmlOptions): string {
  const keys = o.mac ? KEYS.mac : KEYS.other;
  const indent = Math.min(o.indent, MAX_TOOLBAR_INDENT);
  const removed = o.removed.map((l) => `<div class="l">${escapeHtml(lineContent(l)) || ' '}</div>`).join('');
  const single = o.pos.total <= 1 ? ' class="single"' : '';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${o.nonce}';">
<style>
html, body { margin: 0; padding: 0; overflow: hidden; background: var(--vscode-editor-background); }
.tb {
  height: ${o.lineHeight}px; box-sizing: border-box; display: flex; align-items: center; gap: 4px;
  /* ch in the editor font is one column, so the toolbar starts where the code does. */
  font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size);
  padding-left: ${indent}ch; white-space: nowrap; user-select: none;
}
button {
  display: inline-flex; align-items: center; gap: 4px; box-sizing: border-box;
  height: ${Math.max(16, o.lineHeight - 4)}px; padding: 0 8px; margin: 0;
  font-family: var(--vscode-font-family); font-size: 12px; line-height: 1;
  border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; cursor: pointer;
}
button:focus { outline: none; }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
.keep { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
.keep:hover { background: var(--vscode-button-hoverBackground); }
.undo { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
.undo:hover { background: var(--vscode-button-secondaryHoverBackground); }
.nav {
  padding: 0 3px; border-color: transparent; background: transparent;
  color: var(--vscode-descriptionForeground);
}
.nav:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground); }
.sep {
  width: 1px; height: 60%; margin: 0 4px;
  background: var(--vscode-editorWidget-border, var(--vscode-descriptionForeground)); opacity: 0.5;
}
.pos {
  font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-descriptionForeground);
  min-width: 4em; text-align: center; font-variant-numeric: tabular-nums;
}
body.single .multi { display: none; }
.l {
  white-space: pre; tab-size: ${o.tabSize};
  font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size);
  font-weight: var(--vscode-editor-font-weight);
  height: ${o.lineHeight}px; line-height: ${o.lineHeight}px;
  color: var(--vscode-editor-foreground);
  background: var(--vscode-claudeReview-removedLineBackground, var(--vscode-diffEditor-removedLineBackground));
}
</style></head>
<body${single}>
<div class="tb" role="toolbar" aria-label="Review this change">
<button class="keep" data-a="keep" title="Keep this change (${keys.keep})">${ICONS.keep}Keep</button>
<button class="undo" data-a="undo" title="Undo this change (${keys.undo})">${ICONS.undo}Undo</button>
<span class="sep multi"></span>
<button class="nav multi" data-a="prev" title="Previous change (${keys.prev})" aria-label="Previous change">${ICONS.prev}</button>
<span class="pos multi" id="pos">${positionText(o.pos)}</span>
<button class="nav multi" data-a="next" title="Next change (${keys.next})" aria-label="Next change">${ICONS.next}</button>
</div>${removed}
<script nonce="${o.nonce}">
const vscode = acquireVsCodeApi();
const pos = document.getElementById('pos');
for (const b of document.querySelectorAll('button[data-a]')) {
  b.addEventListener('click', () => vscode.postMessage({ action: b.dataset.a }));
}
window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m || m.type !== 'pos') return;
  pos.textContent = (m.index + 1) + ' of ' + m.total;
  document.body.classList.toggle('single', m.total <= 1);
});
vscode.postMessage({ action: 'ready' });
</script>
</body></html>`;
}
