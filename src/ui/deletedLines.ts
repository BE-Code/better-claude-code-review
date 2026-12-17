import * as vscode from 'vscode';
import { Hunk } from '../model/hunks';
import { lineContent } from '../model/lines';

/**
 * Shows the lines a hunk removed. There is a proposed implementation (editor
 * insets, in src/proposed/, which also draw a toolbar above every change) and
 * this stable one, used with the CodeLens; extension.ts picks one from the
 * probed capabilities.
 */
export interface DeletedLinesRenderer extends vscode.Disposable {
  /** Draw the removed lines of `hunks` in `editor`, replacing whatever was drawn before. */
  render(editor: vscode.TextEditor, hunks: readonly Hunk[]): void;
  /** Remove everything drawn in `editor`. */
  clear(editor: vscode.TextEditor): void;
}

/**
 * Stable fallback: a thin red line above where the lines were removed, ghost
 * text such as "3 lines removed", and a hover that shows the removed code.
 */
export class StableDeletedLinesRenderer implements DeletedLinesRenderer {
  private readonly marker = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderStyle: 'solid',
    borderWidth: '1px 0 0 0',
    borderColor: new vscode.ThemeColor('editorGutter.deletedBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly ghost = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor('editorGhostText.foreground'),
      fontStyle: 'italic',
      margin: '0 0 0 2em',
    },
  });

  render(editor: vscode.TextEditor, hunks: readonly Hunk[]): void {
    const doc = editor.document;
    const markers: vscode.DecorationOptions[] = [];
    const ghosts: vscode.DecorationOptions[] = [];
    for (const h of hunks) {
      if (h.removed.length === 0) continue;
      const line = Math.min(h.curStart, doc.lineCount - 1);
      const hover = removedLinesHover(h.removed, doc.languageId);
      markers.push({ range: new vscode.Range(line, 0, line, 0), hoverMessage: hover });
      const end = doc.lineAt(line).range.end;
      const n = h.removed.length;
      const what = h.added.length > 0 ? 'replaced' : 'removed';
      ghosts.push({
        range: new vscode.Range(end, end),
        hoverMessage: hover,
        renderOptions: { after: { contentText: `⌫ ${n} line${n === 1 ? '' : 's'} ${what}` } },
      });
    }
    editor.setDecorations(this.marker, markers);
    editor.setDecorations(this.ghost, ghosts);
  }

  clear(editor: vscode.TextEditor): void {
    editor.setDecorations(this.marker, []);
    editor.setDecorations(this.ghost, []);
  }

  dispose(): void {
    this.marker.dispose();
    this.ghost.dispose();
  }
}

/** A hover showing removed lines as a code block in the document's language. */
export function removedLinesHover(removed: readonly string[], languageId: string): vscode.MarkdownString {
  const body = removed.map(lineContent).join('\n');
  const fence = longestBacktickRun(body) >= 3 ? '`'.repeat(longestBacktickRun(body) + 1) : '```';
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**Removed by Claude** (${removed.length} line${removed.length === 1 ? '' : 's'})\n\n`);
  md.appendMarkdown(`${fence}${languageId}\n${body}\n${fence}`);
  return md;
}

function longestBacktickRun(s: string): number {
  let best = 0;
  for (const m of s.matchAll(/`+/g)) best = Math.max(best, m[0].length);
  return best;
}
