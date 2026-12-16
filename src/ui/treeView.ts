import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewController, Tracked } from '../controller/reviewController';

/** The review list in the Explorer: one row per file, with inline Keep and Undo buttons. */
export class ReviewTreeProvider implements vscode.TreeDataProvider<Tracked>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(private readonly controller: ReviewController) {
    this.sub = controller.onDidChange(() => this.emitter.fire());
  }

  getChildren(element?: Tracked): Tracked[] {
    return element ? [] : this.controller.reviewList();
  }

  getTreeItem(t: Tracked): vscode.TreeItem {
    const item = new vscode.TreeItem(t.uri, vscode.TreeItemCollapsibleState.None);
    const n = t.model.hunks.length;
    const rel = this.controller.displayPath(t);
    const dir = path.dirname(rel);
    const parts = [];
    if (dir && dir !== '.') parts.push(dir);
    const changes = `${n} change${n === 1 ? '' : 's'}`;
    parts.push(t.missing ? 'deleted' : !t.record.existed ? (n === 0 ? 'new empty file' : `new · ${changes}`) : changes);
    item.label = path.basename(t.path);
    item.description = parts.join(' · ');
    item.tooltip = `${t.path}\n${n} change${n === 1 ? '' : 's'} to review`;
    item.contextValue = 'claudeReview.file';
    item.id = t.key;
    item.command = { command: 'claudeReview.openFile', title: 'Open', arguments: [t] };
    return item;
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
