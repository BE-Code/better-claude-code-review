import * as vscode from 'vscode';
import { ReviewController } from '../controller/reviewController';
import { DeletedLinesRenderer } from './deletedLines';

/**
 * Draws review state into every visible editor of a tracked file: a green
 * background and an overview ruler mark on added and changed lines, plus the
 * removed lines through the chosen DeletedLinesRenderer. No gutter bar: an
 * inset cannot draw in the gutter, so removed lines could never match it.
 */
export class ReviewDecorations implements vscode.Disposable {
  private readonly added: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly controller: ReviewController,
    private readonly deleted: DeletedLinesRenderer,
  ) {
    this.added = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('claudeReview.addedLineBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });
    this.disposables.push(
      this.added,
      controller.onDidChange(() => this.renderAll()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.renderAll()),
    );
  }

  renderAll(): void {
    for (const editor of vscode.window.visibleTextEditors) this.renderEditor(editor);
  }

  renderEditor(editor: vscode.TextEditor): void {
    const t = this.controller.getForDocument(editor.document);
    // A detached model (for example a deleted file VS Code still shows) does not match the editor's text.
    if (!t || t.model.isResolved() || t.detached) {
      editor.setDecorations(this.added, []);
      this.deleted.clear(editor);
      return;
    }
    const hunks = t.model.hunks;
    const lastLine = editor.document.lineCount - 1;
    const ranges: vscode.Range[] = [];
    for (const h of hunks) {
      if (h.curEnd <= h.curStart) continue;
      const end = Math.min(h.curEnd - 1, lastLine);
      ranges.push(new vscode.Range(h.curStart, 0, end, 0));
    }
    editor.setDecorations(this.added, ranges);
    this.deleted.render(editor, hunks);
  }

  dispose(): void {
    for (const editor of vscode.window.visibleTextEditors) this.deleted.clear(editor);
    for (const d of this.disposables) d.dispose();
  }
}
