import * as vscode from 'vscode';

/**
 * Gutter diff and peek through the proposed `quickDiffProvider` API. The
 * original resource is the baseline document served by the
 * claude-review-baseline: content provider, whose change event makes VS Code
 * re-read it. Behind the claudeReview.useQuickDiff setting, off by default.
 */
export function registerQuickDiff(originalFor: (uri: vscode.Uri) => vscode.Uri | undefined): vscode.Disposable {
  return vscode.window.registerQuickDiffProvider(
    { scheme: 'file' },
    { provideOriginalResource: (uri: vscode.Uri) => originalFor(uri) },
    'claudeReview',
    'Claude Review',
  );
}
