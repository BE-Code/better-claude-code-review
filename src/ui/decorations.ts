import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewController } from '../controller/reviewController';
import { DeletedLinesRenderer } from './deletedLines';

/**
 * Draws review state into every visible editor of a tracked file: a green
 * background, gutter bar and overview ruler mark on added and changed lines,
 * plus the removed lines through the chosen DeletedLinesRenderer.
 */
export class ReviewDecorations implements vscode.Disposable {
  private readonly added: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly controller: ReviewController,
    private readonly deleted: DeletedLinesRenderer,
    extensionPath: string,
  ) {
    this.added = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      light: { gutterIconPath: path.join(extensionPath, 'media', 'added-light.svg'), gutterIconSize: 'contain' },
      dark: { gutterIconPath: path.join(extensionPath, 'media', 'added-dark.svg'), gutterIconSize: 'contain' },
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
    if (!t || t.model.isResolved()) {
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
