import * as vscode from 'vscode';
import { ReviewController } from '../controller/reviewController';

/**
 * Above every hunk, five lenses on one line:  ^  3 of 21  v  Undo  Keep.
 * Only registered when insets are not in use: the inset toolbar replaces it.
 * VS Code puts a "|" between lenses on the same line; we accept that.
 * Titles are computed each time VS Code asks, so the count is always live.
 */
export class ReviewCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(private readonly controller: ReviewController) {
    this.sub = controller.onDidChange(() => this.emitter.fire());
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const t = this.controller.getForDocument(doc);
    if (!t || t.detached) return [];
    const hunks = t.model.exactHunks();
    const n = hunks.length;
    const uri = doc.uri.toString();
    const lenses: vscode.CodeLens[] = [];
    hunks.forEach((h, i) => {
      // A deletion-only hunk anchors on the line where the removed lines used
      // to start; a new file's single hunk starts on line 0.
      const line = Math.min(h.curStart, doc.lineCount - 1);
      const range = new vscode.Range(line, 0, line, 0);
      const loc = ReviewController.locator(h);
      lenses.push(
        new vscode.CodeLens(range, {
          title: '$(chevron-up)',
          tooltip: 'Previous change',
          command: 'claudeReview.goToChange',
          arguments: [uri, (i - 1 + n) % n],
        }),
        // An empty command id makes VS Code draw the title as plain text.
        new vscode.CodeLens(range, { title: `${i + 1} of ${n}`, command: '' }),
        new vscode.CodeLens(range, {
          title: '$(chevron-down)',
          tooltip: 'Next change',
          command: 'claudeReview.goToChange',
          arguments: [uri, (i + 1) % n],
        }),
        new vscode.CodeLens(range, {
          title: 'Undo',
          tooltip: 'Undo this change',
          command: 'claudeReview.rejectChange',
          arguments: [uri, loc],
        }),
        new vscode.CodeLens(range, {
          title: 'Keep',
          tooltip: 'Keep this change',
          command: 'claudeReview.acceptChange',
          arguments: [uri, loc],
        }),
      );
    });
    return lenses;
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
