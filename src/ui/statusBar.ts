import * as vscode from 'vscode';
import { ReviewController } from '../controller/reviewController';

/** "Claude review: change 3 of 21 · file 1 of 2". Clicking it opens the review list. */
export class ReviewStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('claudeReview.status', vscode.StatusBarAlignment.Right, 100);
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly controller: ReviewController) {
    this.item.name = 'Claude Review';
    this.item.command = 'claudeReview.showFileList';
    this.disposables.push(
      this.item,
      controller.onDidChange(() => this.update()),
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === vscode.window.activeTextEditor) this.update();
      }),
    );
    this.update();
  }

  update(): void {
    const list = this.controller.reviewList();
    if (list.length === 0) {
      this.item.hide();
      return;
    }
    const editor = vscode.window.activeTextEditor;
    const t = editor ? this.controller.getForDocument(editor.document) : undefined;
    const fileIndex = t ? list.indexOf(t) : -1;
    const files = `file ${fileIndex + 1} of ${list.length}`;
    if (t && editor && fileIndex >= 0) {
      const n = t.model.hunks.length;
      const at = t.model.hunkIndexAt(editor.selection.active.line);
      this.item.text =
        at >= 0
          ? `$(diff) Claude review: change ${at + 1} of ${n} · ${files}`
          : `$(diff) Claude review: ${n} change${n === 1 ? '' : 's'} · ${files}`;
    } else {
      this.item.text = `$(diff) Claude review: ${list.length} file${list.length === 1 ? '' : 's'}`;
    }
    this.item.tooltip = 'Claude review: show the files Claude changed';
    this.item.show();
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
