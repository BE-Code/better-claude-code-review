import * as vscode from 'vscode';
import { ReviewController, Tracked } from '../controller/reviewController';
import { readReviewable } from '../store/store';

export const BASELINE_SCHEME = 'claude-review-baseline';

/** Query value for an empty document, used to diff a file that was deleted on disk. */
const EMPTY = 'empty';

/**
 * Serves each tracked file's baseline as a read-only document, so "Open Diff"
 * and quick diff can compare against it. The URI keeps the file's path (so
 * the editor picks the right language and title) and carries the file key in
 * its query.
 */
export class BaselineContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(private readonly controller: ReviewController) {
    this.sub = controller.onDidChangeBaseline((t) => this.emitter.fire(baselineUri(t)));
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    if (uri.query === EMPTY) return '';
    const t = this.controller.get(uri.query);
    if (t) return t.model.baselineText();
    // No longer under review (an Open Diff tab left open after Keep All):
    // the baseline matches the file now, so show the file and no changes.
    const r = readReviewable(vscode.Uri.file(uri.path).fsPath);
    return r.kind === 'text' ? r.content : '';
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}

export function baselineUri(t: Tracked): vscode.Uri {
  return vscode.Uri.from({ scheme: BASELINE_SCHEME, path: t.uri.path, query: t.key });
}

/** The tracked file a baseline document belongs to, for commands run from the diff editor's left side. */
export function trackedForBaselineUri(controller: ReviewController, uri: vscode.Uri): Tracked | undefined {
  if (uri.scheme !== BASELINE_SCHEME) return undefined;
  return uri.query === EMPTY ? controller.getForUri(vscode.Uri.file(uri.path)) : controller.get(uri.query);
}

export function emptyUri(t: Tracked): vscode.Uri {
  return vscode.Uri.from({ scheme: BASELINE_SCHEME, path: t.uri.path, query: EMPTY });
}
