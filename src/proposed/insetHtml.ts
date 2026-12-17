import { lineContent } from '../model/lines';

/**
 * The HTML of one review inset: a toolbar row (previous and next change,
 * "2 of 5", Undo, Keep) above the lines the change removed, if any.
 *
 * No `vscode` import, so unit tests can check it. The webview talks to the
 * extension with messages. It posts `{ action }` for a click, `ready` once
 * loaded, and `{ action: 'layout', width, right }` when it has measured where
 * the visible area ends. It receives `{ type: 'pos', index, total }` when the
 * count changes.
 */

export interface InsetPosition {
  /** Zero-based index of this change in the file. */
  index: number;
  /** Number of changes in the file. */
  total: number;
}

export interface InsetHtmlOptions {
  removed: readonly string[];
  lineHeight: number;
  tabSize: number;
  pos: InsetPosition;
  nonce: string;
  /** Show macOS key names in tooltips. */
  mac: boolean;
}

/** Gap between the buttons and the right edge of the visible editor area, in pixels. */
export const TOOLBAR_RIGHT_MARGIN = 12;

/**
 * Width of the strips that measure the visible area (see the script). Each
 * strip reports its visible part at 1 px steps, so the edge is exact to 1 px.
 */
export const STRIP_WIDTH = 32;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function positionText(pos: InsetPosition): string {
  return `${pos.index + 1} of ${pos.total}`;
}

/** The widest position label for `total` changes: with tabular digits, "total of total". */
export function widestText(total: number): string {
  return `${total} of ${total}`;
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
  const removed = o.removed.map((l) => `<div class="l">${escapeHtml(lineContent(l)) || ' '}</div>`).join('');
  const single = o.pos.total <= 1 ? ' class="single"' : '';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${o.nonce}';">
<style>
html, body { margin: 0; padding: 0; overflow: hidden; background: var(--vscode-editor-background); }
.tb { position: relative; height: ${o.lineHeight}px; user-select: none; }
.btns {
  position: absolute; top: 0; bottom: 0; right: ${TOOLBAR_RIGHT_MARGIN}px;
  display: flex; align-items: center; gap: 4px; white-space: nowrap;
}
.strips { position: absolute; top: 0; left: 0; height: 1px; width: 100%; pointer-events: none; }
.strips div { position: absolute; top: 0; height: 1px; }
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
.navgrp { display: flex; align-items: center; gap: 0; }
/* As wide as the widest label for this total ("21 of 21"), so the buttons do
   not shift between changes, and no wider. A hidden copy sets the width. */
.pos {
  display: inline-grid; padding: 0 2px; text-align: center;
  font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-descriptionForeground);
  font-variant-numeric: tabular-nums;
}
.pos > span { grid-area: 1 / 1; }
.pos > .ghost { visibility: hidden; }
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
<div class="tb" id="tb">
<div class="strips" id="strips"></div>
<div class="btns" id="btns" role="toolbar" aria-label="Review this change">
<span class="navgrp multi">
<button class="nav" data-a="prev" title="Previous change (${keys.prev})" aria-label="Previous change">${ICONS.prev}</button>
<span class="pos"><span id="pos">${positionText(o.pos)}</span><span class="ghost" id="ghost" aria-hidden="true">${widestText(o.pos.total)}</span></span>
<button class="nav" data-a="next" title="Next change (${keys.next})" aria-label="Next change">${ICONS.next}</button>
</span>
<span class="sep multi"></span>
<button class="undo" data-a="undo" title="Undo this change (${keys.undo})">${ICONS.undo}Undo</button>
<button class="keep" data-a="keep" title="Keep this change (${keys.keep})">${ICONS.keep}Keep</button>
</div>
</div>${removed}
<script nonce="${o.nonce}">
const vscode = acquireVsCodeApi();
const pos = document.getElementById('pos');
const ghost = document.getElementById('ghost');
for (const b of document.querySelectorAll('button[data-a]')) {
  b.addEventListener('click', () => vscode.postMessage({ action: b.dataset.a }));
}
window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m || m.type !== 'pos') return;
  pos.textContent = (m.index + 1) + ' of ' + m.total;
  ghost.textContent = m.total + ' of ' + m.total;
  document.body.classList.toggle('single', m.total <= 1);
});

// Keep the buttons at the right edge of the visible editor area.
// VS Code makes an inset as wide as the editor's scroll width: wider than the
// window when a line is long, and it scrolls sideways with the code. A webview
// cannot see the editor's scroll position, but an IntersectionObserver reports
// the part of an element that is on screen after the editor clips it. The row
// is tiled with ${STRIP_WIDTH} px strips, each reporting at 1 px steps, and the
// rightmost visible part of any strip is the visible edge. Until it reports,
// the CSS default (right of the inset) applies.
const btns = document.getElementById('btns');
const strips = document.getElementById('strips');
const STRIP = ${STRIP_WIDTH};
const MARGIN = ${TOOLBAR_RIGHT_MARGIN};
const thresholds = Array.from({ length: STRIP + 1 }, (_, i) => i / STRIP);
const visibleRight = new Map();
let observer;
let lastRight = -1;
let builtWidth = -1;
function place() {
  let right = -1;
  for (const r of visibleRight.values()) right = Math.max(right, r);
  if (right <= 0 || right === lastRight) return;
  lastRight = right;
  btns.style.right = Math.max(0, window.innerWidth - right) + MARGIN + 'px';
  vscode.postMessage({ action: 'layout', width: window.innerWidth, right: right });
}
function build() {
  const width = window.innerWidth;
  if (width === builtWidth || !('IntersectionObserver' in window)) return;
  builtWidth = width;
  if (observer) observer.disconnect();
  visibleRight.clear();
  lastRight = -1;
  strips.textContent = '';
  observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting && e.intersectionRect.width > 0) visibleRight.set(e.target, e.intersectionRect.right);
      else visibleRight.delete(e.target);
    }
    place();
  }, { threshold: thresholds });
  for (let x = 0; x < width; x += STRIP) {
    const s = document.createElement('div');
    s.style.left = x + 'px';
    s.style.width = Math.min(STRIP, width - x) + 'px';
    strips.appendChild(s);
    observer.observe(s);
  }
}
build();
window.addEventListener('resize', build);
vscode.postMessage({ action: 'ready' });
</script>
</body></html>`;
}
