import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Hunk } from '../model/hunks';
import { RejectOutcome, ReviewFile, TextChange, UndoKind } from '../model/reviewFile';
import { hashLines } from '../model/lines';
import {
  BaselineRecord,
  BashEvent,
  BashTooManyEvent,
  EditEvent,
  keyForPath,
  normalizedHash,
  readReviewable,
  realPath,
  Store,
} from '../store/store';
import { log } from './log';

/** A pre event without its post is assumed to be Claude's edit in flight for this long. */
const PRE_EXPIRY_MS = 60_000;
/** How many of Claude's recent content hashes to remember per file. */
const MAX_CLAUDE_HASHES = 50;
/** After a document closes, wait this long before reading the disk (it may reopen at once). */
const CLOSE_CHECK_MS = 300;
/** Debounce for recomputing hunks while the user types. */
const REFRESH_DEBOUNCE_MS = 100;
/** Debounce for writing a changed baseline back to the store. */
const PERSIST_DEBOUNCE_MS = 300;
/** Events for files outside this window's workspace are left for other windows, then cleaned up. */
const FOREIGN_EVENT_MAX_AGE_MS = 10 * 60_000;
const POLL_MS = 2000;
/**
 * A Bash window with no bash-post closes after this long. Claude Code's Bash
 * tool runs a command for at most 10 minutes, and pressing Esc during a
 * command sends no post hook at all.
 */
export const BASH_WINDOW_MS = 11 * 60_000;
/** A bash-too-many warning older than this (for example, found at startup) is only logged. */
const BASH_WARNING_MAX_AGE_MS = 2 * 60_000;

/** Identifies a hunk across recomputes: CodeLens and inset buttons pass this back. */
export interface HunkLocator {
  curStart: number;
  baseStart: number;
  /** Hash of the hunk's removed and added lines. */
  digest?: string;
}

export interface Tracked {
  readonly key: string;
  /** Absolute real path, as the hook recorded it. */
  readonly path: string;
  readonly uri: vscode.Uri;
  readonly record: BaselineRecord;
  readonly model: ReviewFile;
  /** The file does not exist on disk. */
  missing: boolean;
  /**
   * The model follows the file on disk, but VS Code still holds a document
   * for it with other text (its tab closed, or a deleted file still shown).
   * The next change to that document resyncs from its whole text instead of
   * applying the change, whose ranges are relative to text the model never had.
   */
  detached?: boolean;
  /** When a pre event without a post was seen. */
  pendingPreAt?: number;
  /** Timestamp of the latest post event handled, to ignore an older pre. */
  lastPostTs?: string;
  /**
   * Line-ending-normalised hashes of the file content after each of Claude's
   * edits (from post events), most recent last. A reload or revert that lands
   * on one of these texts is Claude's.
   */
  claudeHashes: string[];
  closeTimer?: NodeJS.Timeout;
  /** Keep All was used on a file Claude created, so an empty new file counts as reviewed. */
  creationKept?: boolean;
  /** Non-zero while a reject edit is being applied, so its change event is recognised. */
  expectReject: number;
  persistedBase: readonly string[];
  refreshTimer?: NodeJS.Timeout;
  persistTimer?: NodeJS.Timeout;
  conflictWarnedFor?: string | null;
}

export interface ControllerOptions {
  saveBeforeClaudeEdits: () => boolean;
  /** A command of Claude's changed too many files for them to be added to the review. */
  onBashTooMany?: (ev: BashTooManyEvent) => void;
}

/** A Bash or PowerShell command of Claude's that is running: from its bash-pre event to its bash-post. */
export interface BashWindow {
  toolUseId: string;
  repoRoot: string;
  /** When the hook wrote the bash-pre event (ms since the epoch). */
  openedAt: number;
}

export class ReviewController implements vscode.Disposable {
  private readonly files = new Map<string, Tracked>();
  private readonly docKeys = new Map<string, string>();
  private readonly seenEvents = new Set<string>();
  private readonly bashWindows = new Map<string, BashWindow>();
  private eventsDirStamp = '';
  private workspaceRoots: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];
  private pollTimer?: NodeJS.Timeout;

  private readonly _onDidChange = new vscode.EventEmitter<Tracked | undefined>();
  /** Fires when a file's hunks change, or with undefined when the review list changes. */
  readonly onDidChange = this._onDidChange.event;
  private readonly _onDidChangeBaseline = new vscode.EventEmitter<Tracked>();
  /** Fires when a file's baseline text changes. */
  readonly onDidChangeBaseline = this._onDidChangeBaseline.event;

  constructor(
    readonly store: Store,
    private readonly options: ControllerOptions,
  ) {}

  start(): void {
    this.store.ensure();
    this.computeWorkspaceRoots();
    this.loadAllBaselines();
    this.processEvents();
    for (const t of [...this.files.values()]) this.afterChange(t, { quiet: true });
    this._onDidChange.fire(undefined);

    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(this.store.eventsDir), '*.json'),
      false,
      true,
      true,
    );
    watcher.onDidCreate(() => this.processEvents(), undefined, this.disposables);
    this.disposables.push(watcher);
    this.pollTimer = setInterval(() => this.processEvents(), POLL_MS);

    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChange(e)),
      vscode.workspace.onDidOpenTextDocument((d) => this.onDocumentOpen(d)),
      vscode.workspace.onDidCloseTextDocument((d) => this.onDocumentClose(d)),
      // Closing a tab does not close its document at once (VS Code keeps the
      // model for a while), so look at tabs to know when a file left view.
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        if (e.closed.length === 0) return;
        for (const t of [...this.files.values()]) if (this.isResolved(t)) this.afterChange(t, { quiet: true });
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.computeWorkspaceRoots();
        this.loadAllBaselines();
        for (const [key, t] of this.files) {
          if (!this.isInWorkspace(t.path)) this.forget(key);
        }
        this._onDidChange.fire(undefined);
      }),
    );
  }

  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const t of this.files.values()) {
      if (t.closeTimer) clearTimeout(t.closeTimer);
      if (t.refreshTimer) clearTimeout(t.refreshTimer);
      if (t.persistTimer) {
        clearTimeout(t.persistTimer);
        this.persist(t);
      }
    }
    for (const d of this.disposables) d.dispose();
    this._onDidChange.dispose();
    this._onDidChangeBaseline.dispose();
  }

  // ---------------------------------------------------------------------------
  // Queries

  /** Every tracked file in this window, including ones with no pending hunks. */
  allTracked(): Tracked[] {
    return [...this.files.values()];
  }

  /**
   * Files under review: in the workspace, with changes left. Sorted by path.
   * A resolved file stays tracked (not listed) while its document is open, so
   * VS Code's Undo can bring its changes back into review.
   */
  reviewList(): Tracked[] {
    return [...this.files.values()]
      .filter((t) => !this.isResolved(t))
      .sort((a, b) => this.displayPath(a).localeCompare(this.displayPath(b)));
  }

  /**
   * No changes left to review. An empty file that Claude created has no
   * hunks, but stays under review until it is kept or deleted.
   */
  isResolved(t: Tracked): boolean {
    return t.model.isResolved() && !this.emptyCreationPending(t);
  }

  private emptyCreationPending(t: Tracked): boolean {
    return !t.record.existed && !t.missing && !t.creationKept && t.model.isWholeNewFile();
  }

  get(key: string): Tracked | undefined {
    return this.files.get(key);
  }

  getForDocument(doc: vscode.TextDocument): Tracked | undefined {
    if (doc.uri.scheme !== 'file') return undefined;
    return this.files.get(this.docKey(doc));
  }

  getForUri(uri: vscode.Uri): Tracked | undefined {
    if (uri.scheme !== 'file') return undefined;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (doc) return this.getForDocument(doc);
    return this.files.get(keyForPath(realPath(uri.fsPath)));
  }

  findDocument(t: Tracked): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && this.docKey(d) === t.key);
  }

  /** The file is in an editor tab, or has unsaved changes: VS Code's Undo can still reach it. */
  private isInEditor(t: Tracked): boolean {
    const doc = this.findDocument(t);
    return !!doc && this.docInEditor(doc);
  }

  /** The document is in an editor tab or has unsaved changes. A closed tab leaves its document alive for a while. */
  private docInEditor(doc: vscode.TextDocument): boolean {
    if (doc.isDirty) return true;
    const uri = doc.uri.toString();
    return vscode.window.tabGroups.all.some((g) =>
      g.tabs.some((tab) => {
        const input = tab.input;
        if (input instanceof vscode.TabInputText) return input.uri.toString() === uri;
        if (input instanceof vscode.TabInputTextDiff) return input.modified.toString() === uri;
        return false;
      }),
    );
  }

  /** File system paths a `when` clause may see for tracked files with pending hunks. */
  pendingPaths(): string[] {
    const out = new Set<string>();
    for (const t of this.reviewList()) {
      out.add(t.uri.fsPath);
      const doc = this.findDocument(t);
      if (doc) out.add(doc.uri.fsPath);
    }
    return [...out];
  }

  displayPath(t: Tracked): string {
    for (const root of this.workspaceRoots) {
      if (isUnder(t.path, root)) return path.relative(root, t.path) || path.basename(t.path);
    }
    return vscode.workspace.asRelativePath(t.uri, false);
  }

  resolveHunk(t: Tracked, loc: HunkLocator | number | undefined): number {
    const hunks = t.model.exactHunks();
    if (typeof loc === 'number') return loc < hunks.length ? loc : -1;
    if (!loc) return -1;
    const exact = hunks.findIndex((h) => h.curStart === loc.curStart && h.baseStart === loc.baseStart);
    if (exact >= 0) return exact;
    // The locator is stale (lenses not yet refreshed after a Keep or Undo
    // above it). A Keep shifts later hunks' baseStart, an Undo their
    // curStart; accept the same content with either one unchanged, and never
    // a different hunk.
    if (!loc.digest) return -1;
    return hunks.findIndex(
      (h) => (h.curStart === loc.curStart || h.baseStart === loc.baseStart) && hunkDigest(h) === loc.digest,
    );
  }

  static locator(h: Hunk): HunkLocator {
    return { curStart: h.curStart, baseStart: h.baseStart, digest: hunkDigest(h) };
  }

  // ---------------------------------------------------------------------------
  // Keep and Undo

  accept(t: Tracked, index: number): void {
    t.model.accept(index);
    this.afterChange(t);
  }

  acceptAll(t: Tracked): void {
    if (!t.record.existed) t.creationKept = true;
    t.model.acceptAll();
    this.afterChange(t);
  }

  async reject(t: Tracked, loc: HunkLocator | number): Promise<void> {
    await this.rejectWith(t, () => {
      const index = this.resolveHunk(t, loc);
      return index >= 0 ? t.model.reject(index) : { kind: 'none' };
    });
  }

  async rejectAll(t: Tracked): Promise<void> {
    await this.rejectWith(t, () => (this.emptyCreationPending(t) ? { kind: 'deleteFile' } : t.model.rejectAll()));
  }

  async acceptEverything(): Promise<void> {
    for (const t of this.reviewList()) this.acceptAll(t);
  }

  async rejectEverything(): Promise<void> {
    for (const t of this.reviewList()) await this.rejectAll(t);
  }

  private async rejectWith(t: Tracked, compute: () => RejectOutcome): Promise<void> {
    if (t.missing) {
      await this.restoreMissing(t);
      return;
    }
    // A document still alive after its tab closed counts as closed: an edit
    // there would be an unsaved change nobody can see.
    const openDoc = this.isInEditor(t) ? this.findDocument(t) : undefined;
    if (!openDoc) {
      await this.rejectOnDisk(t, compute);
      return;
    }
    let doc: vscode.TextDocument;
    try {
      doc = await vscode.workspace.openTextDocument(openDoc.uri);
    } catch (err) {
      log.error(`Could not open ${t.path} to undo a change`, err);
      void vscode.window.showErrorMessage(`Claude Review: could not open ${path.basename(t.path)}.`);
      return;
    }
    if (this.files.get(t.key) !== t) return;
    // The edits are computed from the model, so it must hold the document's exact text.
    this.adoptDocumentEol(t, doc);
    const text = doc.getText();
    if (text !== t.model.currentText()) {
      log.warn(`Model was out of sync with ${t.path}; resynced before undo`);
      t.model.applyClaudeText(text);
      this.afterChange(t);
      void vscode.window.showInformationMessage('Claude Review: the file changed. Review the change again.');
      return;
    }

    const outcome = compute();
    if (outcome.kind === 'none') return;
    if (outcome.kind === 'deleteFile') {
      if (!(await this.confirmDelete(t))) return;
      const edit = new vscode.WorkspaceEdit();
      edit.deleteFile(doc.uri, { ignoreIfNotExists: true });
      if (await vscode.workspace.applyEdit(edit)) this.drop(t);
      return;
    }

    const wasDirty = doc.isDirty;
    const edit = new vscode.WorkspaceEdit();
    for (const e of outcome.edits) {
      edit.replace(doc.uri, new vscode.Range(e.start.line, e.start.col, e.end.line, e.end.col), e.text);
    }
    t.expectReject++;
    let ok = false;
    try {
      ok = await vscode.workspace.applyEdit(edit);
    } finally {
      t.expectReject--;
    }
    if (!ok) {
      void vscode.window.showErrorMessage('Claude Review: VS Code refused the undo edit.');
      return;
    }
    // Keep the file on disk in step when it had no unsaved changes before.
    // Save without formatting: format on save, code actions and whitespace
    // trimming would otherwise change the restored text (and their edits
    // would land in the baseline). That command saves only the active editor,
    // so a file in a background tab is left unsaved. The edit stays on VS
    // Code's undo stack either way.
    if (!wasDirty && vscode.window.activeTextEditor?.document === doc) {
      await vscode.commands.executeCommand('workbench.action.files.saveWithoutFormatting');
    }
    this.afterChange(t);
  }

  /** Undo for a file that is not open: change the file on disk directly. */
  private async rejectOnDisk(t: Tracked, compute: () => RejectOutcome): Promise<void> {
    const r = readReviewable(t.path);
    if (r.kind !== 'text') {
      if (r.kind === 'missing') await this.restoreMissing(t);
      else void vscode.window.showErrorMessage(`Claude Review: cannot undo in ${path.basename(t.path)} (${r.reason}).`);
      return;
    }
    if (r.content !== t.model.currentText()) {
      log.warn(`Model was out of sync with ${t.path} on disk; resynced before undo`);
      t.model.applyClaudeText(r.content);
      this.afterChange(t);
      void vscode.window.showInformationMessage('Claude Review: the file changed. Review the change again.');
      return;
    }
    const outcome = compute();
    if (outcome.kind === 'none') return;
    if (outcome.kind === 'deleteFile') {
      if (!(await this.confirmDelete(t))) return;
      const edit = new vscode.WorkspaceEdit();
      edit.deleteFile(t.uri, { ignoreIfNotExists: true });
      if (await vscode.workspace.applyEdit(edit)) this.drop(t);
      return;
    }
    const before = t.model.currentText();
    t.model.applyUserChanges(outcome.edits, { reject: true });
    try {
      // Write in place (not via rename) so the file keeps its permissions.
      fs.writeFileSync(t.path, withBomOf(t.path) + t.model.currentText());
    } catch (err) {
      t.model.applyClaudeText(before);
      log.error(`Could not write ${t.path} to undo a change`, err);
      void vscode.window.showErrorMessage(`Claude Review: could not write ${path.basename(t.path)}.`);
      return;
    }
    this.afterChange(t);
  }

  private async confirmDelete(t: Tracked): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(
      `Delete ${path.basename(t.path)}?`,
      { modal: true, detail: 'Claude created this file. Undoing the change deletes it.' },
      'Delete File',
    );
    return choice === 'Delete File';
  }

  /** Undo for a file that was deleted on disk: write the baseline back. */
  private async restoreMissing(t: Tracked): Promise<void> {
    try {
      fs.mkdirSync(path.dirname(t.path), { recursive: true });
      fs.writeFileSync(t.path, t.model.baselineText());
      t.missing = false;
      t.model.applyClaudeText(t.model.baselineText());
      this.markDetached(t);
      this.afterChange(t);
    } catch (err) {
      log.error(`Could not restore ${t.path}`, err);
      void vscode.window.showErrorMessage(`Claude Review: could not restore ${path.basename(t.path)}.`);
    }
  }

  // ---------------------------------------------------------------------------
  // Store and events

  private loadAllBaselines(): void {
    for (const [key, rec] of this.store.readAllBaselines()) {
      if (this.files.has(key) || !this.isInWorkspace(rec.path)) continue;
      this.track(key, rec);
    }
  }

  private track(key: string, rec: BaselineRecord): Tracked | undefined {
    const uri = vscode.Uri.file(rec.path);
    let missing = false;
    const found = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && this.docKey(d) === key);
    // A document whose tab has closed can outlive its file and fall behind
    // it: only one in an editor (or with unsaved changes) is the truth.
    const doc = found && this.docInEditor(found) ? found : undefined;
    const r = readReviewable(rec.path);
    if (r.kind === 'skip' && !doc) {
      log.info(`Not reviewing ${rec.path}: ${r.reason}`);
      return undefined;
    }
    // Deleted on disk: reviewed as a deletion, even while VS Code still shows the old text.
    if (r.kind === 'missing') missing = true;
    const disk = r.kind === 'text' ? r.content : '';
    // With unsaved edits, start from the disk content and then apply the
    // difference as the user's, so their own typing is not shown as Claude's.
    const dirtyDoc = doc?.isDirty && r.kind === 'text' ? doc : undefined;
    const current = doc && !dirtyDoc && !missing ? doc.getText() : disk;
    const model = new ReviewFile({ path: rec.path, existed: rec.existed, baseline: rec.content, current });
    const t: Tracked = {
      key,
      path: rec.path,
      uri,
      record: rec,
      model,
      missing,
      claudeHashes: [],
      expectReject: 0,
      persistedBase: model.baselineLines,
    };
    this.files.set(key, t);
    this.trackedDuringFlush?.add(key);
    // Open diff tabs from an earlier review of this file show the same URI.
    this._onDidChangeBaseline.fire(t);
    if (doc && !missing) this.adoptDocumentEol(t, doc);
    if (dirtyDoc) {
      model.replaceCurrentAsUser(dirtyDoc.getText());
      model.refresh();
    }
    this.markDetached(t);
    return t;
  }

  /** After the model was set from the disk: does a document VS Code holds now differ from it? */
  private markDetached(t: Tracked): void {
    const doc = this.findDocument(t);
    t.detached = !!doc && doc.getText() !== t.model.currentText();
  }

  /** Match the baseline's line endings to the open document's (VS Code normalises mixed endings). */
  private adoptDocumentEol(t: Tracked, doc: vscode.TextDocument): void {
    t.model.normalizeBaselineEol(doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
  }

  /** Keys tracked while processing events, so a change event does not apply its change twice. */
  private trackedDuringFlush?: Set<string>;

  /** Read and apply new event files. Cheap when there are none. */
  processEvents(): void {
    let names: string[];
    try {
      // Stamp first: an event written during the listing then shows up as a
      // changed stamp next time, rather than hiding until the next poll.
      this.eventsDirStamp = this.dirStamp();
      names = this.store.listEventNames();
    } catch (err) {
      log.error('Could not read the events folder', err);
      return;
    }
    const touched = new Set<Tracked>();
    const now = Date.now();
    for (const name of names) {
      if (this.seenEvents.has(name)) {
        if (now - Store.eventTime(name) > FOREIGN_EVENT_MAX_AGE_MS) this.store.deleteEvent(name);
        continue;
      }
      this.seenEvents.add(name);
      const ev = this.store.readEvent(name);
      if (!ev) {
        log.warn(`Unreadable event ${name}`);
        continue;
      }
      if (ev.kind !== 'file') {
        // Left in place: another window on the same repository may need it.
        // The age-based cleanup above deletes it.
        try {
          this.handleBashEvent(ev);
        } catch (err) {
          log.error(`Failed to handle event ${name}`, err);
        }
        continue;
      }
      if (!this.isInWorkspace(ev.path)) continue;
      try {
        const t = this.handleEvent(ev);
        if (t) touched.add(t);
      } catch (err) {
        log.error(`Failed to handle event ${name}`, err);
      }
      this.store.deleteEvent(name);
    }
    // Forget names that are gone so the set does not grow without bound.
    if (this.seenEvents.size > names.length) {
      const present = new Set(names);
      for (const n of this.seenEvents) if (!present.has(n)) this.seenEvents.delete(n);
    }
    for (const t of touched) this.afterChange(t);
    this.pruneBashWindows(now);
    // Expire pre events that never got their post (Claude's edit failed or the
    // user denied it), and drop resolved files whose document has closed.
    for (const t of [...this.files.values()]) {
      if (touched.has(t)) continue;
      if (t.missing && this.recreatedOnDisk(t)) continue;
      const expired = t.pendingPreAt !== undefined && now - t.pendingPreAt >= PRE_EXPIRY_MS;
      if (expired) t.pendingPreAt = undefined;
      if (expired || (this.isResolved(t) && !this.isInEditor(t))) this.afterChange(t, { quiet: !expired });
    }
  }

  /** Process events only if the events folder changed since the last look. */
  private processEventsIfChanged(): void {
    if (this.dirStamp() !== this.eventsDirStamp) this.processEvents();
  }

  private dirStamp(): string {
    try {
      const st = fs.statSync(this.store.eventsDir);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return '';
    }
  }

  // ---------------------------------------------------------------------------
  // Bash windows
  //
  // While Claude's command runs, it can change files that are open and under
  // review. VS Code reloads them before the post hook has written their post
  // events, so without this the reload would look like the user's change.

  private handleBashEvent(ev: BashEvent): void {
    if (!this.overlapsWorkspace(ev.repoRoot)) return;
    const at = Store.eventTime(ev.name);
    const openedAt = Number.isFinite(at) ? at : Date.now();
    const age = Date.now() - openedAt;
    switch (ev.kind) {
      case 'bash-pre':
        if (age >= BASH_WINDOW_MS) return;
        this.bashWindows.set(ev.toolUseId, { toolUseId: ev.toolUseId, repoRoot: ev.repoRoot, openedAt });
        log.info(`Claude is running a command in ${ev.repoRoot}`);
        return;
      case 'bash-post':
        if (this.bashWindows.delete(ev.toolUseId)) log.info(`Claude's command finished in ${ev.repoRoot}`);
        return;
      case 'bash-too-many':
        log.warn(`Claude's command changed ${ev.count} files in ${ev.repoRoot}; not added to the review: ${ev.command ?? '(unknown command)'}`);
        if (age < BASH_WARNING_MAX_AGE_MS) this.options.onBashTooMany?.(ev);
        return;
    }
  }

  private pruneBashWindows(now = Date.now()): void {
    for (const [id, w] of this.bashWindows) {
      if (now - w.openedAt >= BASH_WINDOW_MS) {
        this.bashWindows.delete(id);
        log.warn(`Claude's command in ${w.repoRoot} sent no end event; stopped treating changes there as Claude's`);
      }
    }
  }

  /** Commands of Claude's running now in a repository that overlaps this window's workspace. */
  openBashWindows(): BashWindow[] {
    this.pruneBashWindows();
    return [...this.bashWindows.values()];
  }

  /** Is one of Claude's commands running in a repository that contains `filePath`? */
  private inBashWindow(filePath: string): boolean {
    return this.openBashWindows().some((w) => isUnder(filePath, w.repoRoot));
  }

  /** A repository overlaps the workspace when either contains the other (a monorepo's root is above the folder). */
  private overlapsWorkspace(repoRoot: string): boolean {
    return this.workspaceRoots.some((root) => isUnder(root, repoRoot) || isUnder(repoRoot, root));
  }

  /**
   * A file shown as deleted exists again (recreated by hand, or by another
   * tool): track it as a normal file. Returns true if it did.
   */
  private recreatedOnDisk(t: Tracked): boolean {
    const r = readReviewable(t.path);
    if (r.kind !== 'text') return false;
    log.info(`${this.displayPath(t)} exists again`);
    t.missing = false;
    // Not Claude's (its edits come with events): the user's, inside the deletion hunk.
    t.model.replaceCurrentAsUser(r.content);
    t.model.refresh();
    this.markDetached(t);
    this.afterChange(t);
    return true;
  }

  private handleEvent(ev: EditEvent): Tracked | undefined {
    const key = keyForPath(ev.path);
    let t = this.files.get(key);
    const age = Date.now() - Store.eventTime(ev.name);
    if (ev.phase === 'pre') {
      t ??= this.loadOrCreateBaseline(key, ev.path);
      if (!t) return undefined;
      // Ignore a stale pre: too old, or older than a post we already handled.
      const afterLastPost = !t.lastPostTs || ev.ts > t.lastPostTs;
      if (!(age > PRE_EXPIRY_MS) && afterLastPost) t.pendingPreAt = Date.now();
      log.info(`Claude is editing ${this.displayPath(t)}`);
      if (this.options.saveBeforeClaudeEdits()) {
        const doc = this.findDocument(t);
        if (doc?.isDirty) void doc.save();
      }
      return t;
    }
    t ??= this.loadOrCreateBaseline(key, ev.path, { onlyExisting: true });
    if (!t) return undefined;
    t.pendingPreAt = undefined;
    t.lastPostTs = ev.ts;
    if (ev.contentHashNormalized) {
      t.claudeHashes = t.claudeHashes.filter((h) => h !== ev.contentHashNormalized);
      t.claudeHashes.push(ev.contentHashNormalized);
      if (t.claudeHashes.length > MAX_CLAUDE_HASHES) t.claudeHashes.shift();
    }
    this.syncAfterPost(t, ev.contentHashNormalized ?? null);
    log.info(`Claude finished editing ${this.displayPath(t)}`);
    return t;
  }

  private loadOrCreateBaseline(key: string, filePath: string, opts: { onlyExisting?: boolean } = {}): Tracked | undefined {
    const rec = this.store.readBaseline(key);
    if (rec) return this.track(key, rec);
    if (opts.onlyExisting) return undefined;
    // The hook saw a baseline and skipped writing one, but we have since
    // deleted it. Snapshot what we can so Claude's edit is still reviewed.
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && this.docKey(d) === key);
    let content: string | null;
    if (doc && !doc.isDirty) {
      content = doc.getText();
    } else {
      const r = readReviewable(filePath);
      if (r.kind === 'skip') return undefined;
      content = r.kind === 'text' ? r.content : null;
    }
    const created: BaselineRecord = {
      path: filePath,
      existed: content !== null,
      content,
      createdAt: new Date().toISOString(),
      sessionId: null,
    };
    log.warn(`No baseline for ${filePath} at a pre event; created one from the current content`);
    this.store.writeBaseline(key, created);
    return this.track(key, created);
  }

  private syncAfterPost(t: Tracked, hash: string | null): void {
    // Only a document in an editor follows the file (a closed tab's document
    // can lag behind it), and not when Claude deleted the file (no hash).
    const found = this.findDocument(t);
    const doc = found && hash !== null && this.docInEditor(found) ? found : undefined;
    if (doc) {
      const text = doc.getText();
      if (hash && normalizedHash(text) === hash) {
        this.adoptDocumentEol(t, doc);
        t.model.applyClaudeText(text);
        return;
      }
      if (doc.isDirty) {
        if (t.conflictWarnedFor !== hash) {
          t.conflictWarnedFor = hash;
          void this.warnConflict(t, doc);
        }
      }
      // Otherwise VS Code has not reloaded the file yet; its change event will
      // bring Claude's text. The file stays tracked meanwhile because its
      // document is open.
      return;
    }
    const r = readReviewable(t.path);
    if (r.kind === 'text') {
      t.missing = false;
      t.model.applyClaudeText(r.content);
    } else if (r.kind === 'missing') {
      t.missing = true;
      t.model.applyClaudeText('');
    } else {
      log.info(`Not reviewing ${t.path} after Claude's edit: ${r.reason}`);
    }
    this.markDetached(t);
  }

  /**
   * Is this change VS Code reloading the file (or a Revert), not a keystroke?
   * Call before the change is applied to the model. A reload leaves the
   * document equal to the file on disk; a keystroke does not, since it is not
   * saved. A reload can also be stale (the file changed again before VS Code
   * handled it): then the disk differs from the text before the change too,
   * which typing in a clean document never causes. Line endings are ignored
   * (VS Code may normalise them on load).
   */
  private looksLikeReload(t: Tracked, doc: vscode.TextDocument): boolean {
    const r = readReviewable(t.path);
    if (r.kind !== 'text') return false;
    const disk = normalizedHash(r.content);
    return disk === normalizedHash(doc.getText()) || disk !== normalizedHash(t.model.currentText());
  }

  /**
   * The model followed the disk while VS Code held a document with other
   * text, and that document changed. Take its whole text: Claude's if this is
   * a reload Claude could have caused, the user's otherwise.
   */
  private resyncFromDocument(t: Tracked, doc: vscode.TextDocument): void {
    t.detached = false;
    const text = doc.getText();
    const r = readReviewable(t.path);
    if (r.kind === 'missing' && !doc.isDirty) {
      // Still deleted: VS Code shows the old text of a deleted file.
      this.markDetached(t);
      this.afterChange(t);
      return;
    }
    t.missing = false;
    this.adoptDocumentEol(t, doc);
    if (text !== t.model.currentText()) {
      const onDisk = r.kind === 'text' && normalizedHash(r.content) === normalizedHash(text);
      const claudes = this.claudeEditPending(t) || this.matchesClaude(t, text) || this.inBashWindow(t.path);
      if (!doc.isDirty && onDisk && claudes) {
        t.model.applyClaudeText(text);
      } else {
        t.model.replaceCurrentAsUser(text);
        t.model.refresh();
      }
    }
    this.afterChange(t);
  }

  /** Does `text` match the file content after one of Claude's recent edits? */
  private matchesClaude(t: Tracked, text: string): boolean {
    return t.claudeHashes.length > 0 && t.claudeHashes.includes(normalizedHash(text));
  }

  private claudeEditPending(t: Tracked): boolean {
    return t.pendingPreAt !== undefined && Date.now() - t.pendingPreAt < PRE_EXPIRY_MS;
  }

  private async warnConflict(t: Tracked, doc: vscode.TextDocument): Promise<void> {
    const name = path.basename(t.path);
    const choice = await vscode.window.showWarningMessage(
      `Claude changed ${name} on disk, but it has unsaved changes in VS Code.`,
      'Compare',
      'Keep mine',
    );
    if (choice === 'Compare') {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.files.action.compareWithSaved');
    }
  }

  // ---------------------------------------------------------------------------
  // Document events

  private onDocumentChange(e: vscode.TextDocumentChangeEvent): void {
    if (e.contentChanges.length === 0 || e.document.uri.scheme !== 'file') return;
    // A pre event for this file may not have reached us yet (the watcher can
    // lag behind VS Code reloading the file). Look before deciding whose change this is.
    this.trackedDuringFlush = new Set();
    this.processEventsIfChanged();
    const justTracked = this.trackedDuringFlush;
    this.trackedDuringFlush = undefined;
    const doc = e.document;
    const t = this.getForDocument(doc);
    if (!t) return;
    if (justTracked.has(t.key) && !t.detached) {
      // The model was just built from the document, which already includes this change.
      t.missing = false;
      this.afterChange(t);
      return;
    }
    if (t.detached) {
      this.resyncFromDocument(t, doc);
      return;
    }
    t.missing = false;
    const changes: TextChange[] = e.contentChanges.map((c) => ({
      start: { line: c.range.start.line, col: c.range.start.character },
      end: { line: c.range.end.line, col: c.range.end.character },
      text: c.text,
    }));

    if (!doc.isDirty && doc.getText() === t.model.currentText()) {
      // Already in the model: VS Code reloaded a file we wrote ourselves.
      this.afterChange(t);
      return;
    }
    if (t.expectReject > 0) {
      t.model.applyUserChanges(changes, { reject: true });
      this.afterChange(t);
      return;
    }
    const undo: UndoKind | undefined =
      e.reason === vscode.TextDocumentChangeReason.Undo
        ? 'undo'
        : e.reason === vscode.TextDocumentChangeReason.Redo
          ? 'redo'
          : undefined;
    if (undo) {
      t.model.applyUserChanges(changes, { undo });
      this.scheduleRefresh(t, doc);
      return;
    }
    // Claude only writes to disk, so its change reaches an open document as a
    // reload (or a Revert), after which the document has no unsaved changes
    // and equals the file on disk. Typing leaves it dirty, except that the
    // change event for the first edit of a clean document still says not
    // dirty (VS Code 1.151 sends the dirty state in a second, empty event).
    // That edit is not on disk, though, so the user's own edits never count
    // as Claude's, even when they happen to recreate Claude's text. While one
    // of Claude's commands runs in the file's repository, a reload is
    // Claude's: the command's post events come only after it ends.
    if (
      !doc.isDirty &&
      (this.claudeEditPending(t) || this.matchesClaude(t, doc.getText()) || this.inBashWindow(t.path)) &&
      this.looksLikeReload(t, doc)
    ) {
      this.adoptDocumentEol(t, doc);
      t.model.applyClaudeText(doc.getText());
      this.afterChange(t);
      return;
    }
    t.model.applyUserChanges(changes);
    this.scheduleRefresh(t, doc);
  }

  private onDocumentOpen(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file') return;
    this.docKeys.delete(doc.uri.toString());
    const t = this.getForDocument(doc);
    if (!t) return;
    if (t.closeTimer) {
      // Reopened right after closing (for example, a language mode change): nothing changed.
      clearTimeout(t.closeTimer);
      t.closeTimer = undefined;
    }
    t.detached = false;
    this.adoptDocumentEol(t, doc);
    const text = doc.getText();
    if (text !== t.model.currentText()) {
      if (doc.isDirty) {
        // Unsaved edits (restored by VS Code): those are the user's.
        t.model.replaceCurrentAsUser(text);
        t.model.refresh();
      } else {
        // Changed on disk while closed. Show it for review rather than
        // folding it into the baseline unseen.
        t.model.applyClaudeText(text);
      }
    }
    t.missing = false;
    this.afterChange(t);
  }

  private onDocumentClose(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file') return;
    const t = this.getForDocument(doc);
    this.docKeys.delete(doc.uri.toString());
    if (!t) return;
    if (t.closeTimer) clearTimeout(t.closeTimer);
    // VS Code closes and reopens a document when its language changes, so wait
    // a moment and skip the check if it came back.
    t.closeTimer = setTimeout(() => {
      t.closeTimer = undefined;
      if (this.files.get(t.key) !== t || this.findDocument(t)) return;
      t.detached = false;
      // If unsaved changes were discarded, the file on disk is now the truth.
      const r = readReviewable(t.path);
      if (r.kind === 'text' && r.content !== t.model.currentText()) {
        if (this.matchesClaude(t, r.content)) {
          // Claude's edit that the user's unsaved changes were hiding ("Don't Save").
          t.model.applyClaudeText(r.content);
        } else {
          t.model.replaceCurrentAsUser(r.content);
          t.model.refresh();
        }
      } else if (r.kind === 'missing') {
        t.missing = true;
        t.model.applyClaudeText('');
      }
      this.afterChange(t);
    }, CLOSE_CHECK_MS);
  }

  private scheduleRefresh(t: Tracked, doc: vscode.TextDocument): void {
    if (t.refreshTimer) clearTimeout(t.refreshTimer);
    t.refreshTimer = setTimeout(() => {
      t.refreshTimer = undefined;
      if (this.files.get(t.key) !== t) return;
      t.model.refresh();
      // Safety net: the model must mirror the document exactly.
      if (!doc.isClosed) {
        const text = doc.getText();
        if (text !== t.model.currentText()) {
          log.warn(`Model drifted from ${t.path}; resyncing`);
          t.model.applyClaudeText(text);
        }
      }
      this.afterChange(t);
    }, REFRESH_DEBOUNCE_MS);
  }

  // ---------------------------------------------------------------------------
  // Bookkeeping

  /**
   * After any change: persist a changed baseline, tell the UI, and drop the
   * file once it is resolved and no longer in an editor. While it is, VS
   * Code's Undo could still bring Claude's text back, so a resolved file only
   * leaves the review list and keeps its baseline.
   */
  private afterChange(t: Tracked, opts: { quiet?: boolean } = {}): void {
    if (this.files.get(t.key) !== t) return;
    if (this.isResolved(t) && !this.claudeEditPending(t) && t.expectReject === 0 && !this.isInEditor(t)) {
      this.drop(t, opts);
      return;
    }
    t.model.refresh();
    if (t.model.baselineLines !== t.persistedBase) {
      this._onDidChangeBaseline.fire(t);
      this.schedulePersist(t);
    }
    if (!opts.quiet) this._onDidChange.fire(t);
  }

  private schedulePersist(t: Tracked): void {
    if (t.persistTimer) clearTimeout(t.persistTimer);
    t.persistTimer = setTimeout(() => {
      t.persistTimer = undefined;
      if (this.files.get(t.key) === t) this.persist(t);
    }, PERSIST_DEBOUNCE_MS);
  }

  private persist(t: Tracked): void {
    if (t.model.baselineLines === t.persistedBase) return;
    const base = t.model.baselineText();
    const existed = t.record.existed || base.length > 0 || !!t.creationKept;
    try {
      this.store.writeBaseline(t.key, { ...t.record, existed, content: existed ? base : null });
      t.persistedBase = t.model.baselineLines;
    } catch (err) {
      log.error(`Could not save the baseline for ${t.path}`, err);
    }
  }

  /** The file is fully reviewed: delete its baseline and stop tracking it. */
  private drop(t: Tracked, opts: { quiet?: boolean } = {}): void {
    if (t.closeTimer) clearTimeout(t.closeTimer);
    if (t.refreshTimer) clearTimeout(t.refreshTimer);
    if (t.persistTimer) clearTimeout(t.persistTimer);
    this.store.deleteBaseline(t.key);
    this.files.delete(t.key);
    log.info(`Review finished for ${t.path}`);
    this._onDidChangeBaseline.fire(t);
    if (!opts.quiet) {
      this._onDidChange.fire(t);
      this._onDidChange.fire(undefined);
    }
  }

  /** Stop tracking without touching the store (file left the workspace). */
  private forget(key: string): void {
    const t = this.files.get(key);
    if (!t) return;
    if (t.closeTimer) clearTimeout(t.closeTimer);
    if (t.refreshTimer) clearTimeout(t.refreshTimer);
    if (t.persistTimer) {
      clearTimeout(t.persistTimer);
      this.persist(t);
    }
    this.files.delete(key);
  }

  private docKey(doc: vscode.TextDocument): string {
    const id = doc.uri.toString();
    let key = this.docKeys.get(id);
    if (!key) {
      key = keyForPath(realPath(doc.uri.fsPath));
      this.docKeys.set(id, key);
    }
    return key;
  }

  private computeWorkspaceRoots(): void {
    const roots = new Set<string>();
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      if (f.uri.scheme !== 'file') continue;
      roots.add(f.uri.fsPath);
      roots.add(realPath(f.uri.fsPath));
    }
    this.workspaceRoots = [...roots];
  }

  isInWorkspace(p: string): boolean {
    return this.workspaceRoots.some((root) => isUnder(p, root));
  }

  get workspaceRootCount(): number {
    return this.workspaceRoots.length;
  }
}

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

function isUnder(p: string, root: string): boolean {
  const a = caseInsensitive ? p.toLowerCase() : p;
  const b = caseInsensitive ? root.toLowerCase() : root;
  if (a === b) return true;
  const withSep = b.endsWith(path.sep) ? b : b + path.sep;
  return a.startsWith(withSep);
}

function hunkDigest(h: Hunk): string {
  return hashLines([...h.removed, '\u0000', ...h.added]);
}

/** The UTF-8 byte order mark if the file starts with one (readReviewable drops it). */
function withBomOf(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(3);
      const n = fs.readSync(fd, buf, 0, 3, 0);
      return n === 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? '\ufeff' : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}
