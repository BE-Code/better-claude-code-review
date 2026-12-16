import { computeHunks, Hunk } from './hunks';
import { applyEdit, eolLength, hashLines, joinLines, linesEqual, Pos, splitLines, startOfLine } from './lines';

/**
 * A change to the current text, in the coordinates of the text before the
 * change (the same shape as one entry of VS Code's contentChanges).
 */
export interface TextChange {
  start: Pos;
  end: Pos;
  text: string;
}

/** What the caller must do to carry out a reject. */
export type RejectOutcome =
  /** Apply these edits to the document. They do not overlap and are sorted last-first. */
  | { kind: 'edits'; edits: TextChange[] }
  /** The file did not exist before Claude created it: delete it (after confirming). */
  | { kind: 'deleteFile' }
  | { kind: 'none' };

/** How many changes the model remembers so Undo and Redo can be matched to them. */
const MAX_HISTORY = 500;
/** Files with more lines than this skip the history (hashing every change would be slow). */
const MAX_HISTORY_LINES = 20_000;

/**
 * One recorded change, mirroring VS Code's undo stack. `before` and `after`
 * are hashes of the current text; `baseBefore` and `baseAfter` are the
 * baseline arrays (immutable, so keeping them is cheap).
 */
interface HistoryEntry {
  before: string;
  after: string;
  baseBefore: readonly string[];
  baseAfter: readonly string[];
  /** A Keep: changes the baseline only. VS Code cannot undo it, so Undo must not either. */
  accept?: boolean;
}

export type UndoKind = 'undo' | 'redo';

/**
 * Review state for one file: the baseline text and the current text.
 *
 * Hunks are never the source of truth. They are recomputed from the two texts
 * by `refresh()`. Between a user edit and the next refresh, the model keeps
 * the old hunks with their line ranges shifted to account for the edit, which
 * is enough to decide whether the next keystroke falls inside or outside a
 * hunk. Callers debounce `refresh()` while the user types.
 *
 * This module has no dependency on `vscode`.
 */
export class ReviewFile {
  readonly path: string;
  /** False when Claude created the file: the baseline is "no file". */
  readonly existed: boolean;

  private base: readonly string[];
  private cur: readonly string[];
  private hunkList: Hunk[];
  private stale = false;
  /**
   * Changes in order, so an Undo or Redo can be matched to what it reverses.
   * Entries before `historyPos` are done; entries from it on can be redone.
   */
  private history: HistoryEntry[] = [];
  private historyPos = 0;
  private _version = 0;

  constructor(opts: { path: string; existed: boolean; baseline: string | null; current: string }) {
    this.path = opts.path;
    this.existed = opts.existed;
    this.base = opts.existed && opts.baseline !== null ? splitLines(opts.baseline) : [];
    this.cur = splitLines(opts.current);
    this.hunkList = computeHunks(this.base, this.cur);
  }

  /** Increments on every change to either text. */
  get version(): number {
    return this._version;
  }

  /** True when `hunks` is an approximation awaiting `refresh()`. */
  get isStale(): boolean {
    return this.stale;
  }

  /**
   * The hunks, ordered top to bottom. After a user edit and before `refresh()`
   * the ranges are shifted approximations; call `refresh()` for exact hunks.
   */
  get hunks(): readonly Hunk[] {
    return this.hunkList;
  }

  /** Exact hunks, refreshing first if needed. */
  exactHunks(): readonly Hunk[] {
    this.refresh();
    return this.hunkList;
  }

  /** Recompute hunks from the two texts. Returns true if anything was recomputed. */
  refresh(): boolean {
    if (!this.stale) return false;
    this.hunkList = computeHunks(this.base, this.cur);
    this.stale = false;
    return true;
  }

  get baselineLines(): readonly string[] {
    return this.base;
  }

  get currentLines(): readonly string[] {
    return this.cur;
  }

  baselineText(): string {
    return joinLines(this.base);
  }

  currentText(): string {
    return joinLines(this.cur);
  }

  /** True when the baseline equals the current text, so the file leaves review. */
  isResolved(): boolean {
    return linesEqual(this.base, this.cur);
  }

  // ---------------------------------------------------------------------------
  // Changes to the current text

  /** Claude changed the file. The baseline stays as it is. */
  applyClaudeText(text: string): void {
    const next = splitLines(text);
    if (linesEqual(next, this.cur)) return;
    const mark = this.beginRecord();
    this.cur = next;
    this.endRecord(mark);
    this.markChanged(true);
    this.refresh();
  }

  /**
   * Re-terminate every baseline line with `eol`. VS Code normalises a file with
   * mixed line endings when it loads it, so the baseline the hook saved from
   * disk must match before the two can be compared.
   */
  normalizeBaselineEol(eol: '\n' | '\r\n'): boolean {
    let changed = false;
    const next = this.base.map((line) => {
      const n = eolLength(line);
      if (n === 0 || line.endsWith(eol) && n === eol.length) return line;
      changed = true;
      return line.slice(0, line.length - n) + eol;
    });
    if (!changed) return false;
    this.base = next;
    this.history = [];
    this.historyPos = 0;
    this.markChanged(true);
    this.refresh();
    return true;
  }

  /**
   * The user changed the document. `changes` are in the coordinates of the
   * text before the whole event, the way VS Code reports them, and must not
   * overlap. They are applied last-first so earlier coordinates stay valid.
   *
   * A change that touches a hunk only changes the current text, so the hunk
   * stays highlighted. A change outside every hunk is applied to the baseline
   * too, at the mapped position, so it never shows up as a new hunk.
   *
   * Pass `reject: true` for the change event that carries out a reject, so it
   * only touches the current text.
   *
   * Pass `undo` for VS Code's Undo or Redo. The model looks for the recorded
   * change the document just went back (or forward) across and restores the
   * baseline it had then, so Undo reverses exactly what happened: typing
   * outside a hunk leaves the baseline again, an Undo of a hunk brings the
   * hunk back, and Undo then Redo of Claude's edit shows it again. If a Keep
   * happened in between, only the current text changes, so the Keep stands.
   * If no recorded change matches, the change is treated like typing.
   */
  applyUserChanges(
    changes: readonly TextChange[],
    opts: { undo?: UndoKind; reject?: boolean } = {},
  ): void {
    if (changes.length === 0) return;
    const ordered = [...changes].sort((a, b) => comparePos(b.start, a.start));

    if (opts.reject || opts.undo) {
      let next: readonly string[] = this.cur;
      for (const ch of ordered) next = applyEdit(next, ch.start, ch.end, ch.text).lines;
      if (opts.undo && this.applyUndo(opts.undo, next)) return;
      if (opts.reject) {
        const mark = this.beginRecord();
        this.cur = next;
        this.endRecord(mark);
        this.markChanged(true);
        this.refresh();
        return;
      }
      // No recorded change matches: fall through and treat it like typing.
      this.history = [];
      this.historyPos = 0;
    }

    const mark = this.beginRecord();
    for (const ch of ordered) this.applyOneUserChange(ch);
    this.endRecord(mark);
  }

  /** Match an Undo or Redo that produced `next` to the history. Returns false if nothing matches. */
  private applyUndo(kind: UndoKind, next: readonly string[]): boolean {
    if (!this.historyEnabled(next)) return false;
    const target = hashLines(next);
    const h = this.history;
    let base: readonly string[] | undefined;
    let keptSince = false;
    if (kind === 'undo') {
      let i = this.historyPos - 1;
      while (i >= 0 && h[i].before !== target) i--;
      if (i < 0) return false;
      for (let k = i; k < this.historyPos; k++) if (h[k].accept) keptSince = true;
      base = h[i].baseBefore;
      this.historyPos = i;
    } else {
      let j = this.historyPos;
      while (j < h.length && h[j].after !== target) j++;
      if (j >= h.length) return false;
      for (let k = this.historyPos; k <= j; k++) if (h[k].accept) keptSince = true;
      base = h[j].baseAfter;
      this.historyPos = j + 1;
    }
    // Keep accept entries reachable for later Undo/Redo, but a Keep is never undone.
    if (!keptSince) this.base = base;
    this.cur = next;
    this.markChanged(true);
    this.refresh();
    return true;
  }

  private historyEnabled(lines: readonly string[] = this.cur): boolean {
    return lines.length <= MAX_HISTORY_LINES;
  }

  /** Call before a change: remembers the state it starts from. */
  private beginRecord(): { before: string; baseBefore: readonly string[] } | undefined {
    if (!this.historyEnabled()) return undefined;
    return { before: this.currentHash(), baseBefore: this.base };
  }

  /** Call after a change: records it and drops anything that could have been redone. */
  private endRecord(mark: { before: string; baseBefore: readonly string[] } | undefined, accept = false): void {
    if (!mark || !this.historyEnabled()) {
      this.history = [];
      this.historyPos = 0;
      this.lastHash = undefined;
      return;
    }
    const after = hashLines(this.cur);
    this.lastHash = { lines: this.cur, hash: after };
    if (after === mark.before && this.base === mark.baseBefore) return;
    this.history.length = this.historyPos;
    this.history.push({ before: mark.before, after, baseBefore: mark.baseBefore, baseAfter: this.base, accept });
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
    this.historyPos = this.history.length;
  }

  /** Hash of the current text, cached against the array it was computed for. */
  private lastHash?: { lines: readonly string[]; hash: string };
  private currentHash(): string {
    if (this.lastHash?.lines !== this.cur) this.lastHash = { lines: this.cur, hash: hashLines(this.cur) };
    return this.lastHash.hash;
  }

  /**
   * The document now holds `text` for a reason the caller cannot describe as
   * individual changes (for example, it was reopened after an outside edit).
   * Treat the difference as one user change.
   */
  replaceCurrentAsUser(text: string): void {
    const change = computeChange(this.cur, text);
    if (change) this.applyUserChanges([change]);
  }

  private applyOneUserChange(ch: TextChange): void {
    const sL = ch.start.line;
    const eL = ch.end.line;
    const isInsert = sL === eL && ch.start.col === ch.end.col;
    const touched: number[] = [];
    this.hunkList.forEach((h, i) => {
      let inside: boolean;
      if (!isInsert) {
        inside = sL < h.curEnd && eL >= h.curStart;
      } else if (h.curStart < h.curEnd) {
        // Appending at the very end of the file, right after a hunk that runs
        // to the end, extends that hunk: there is no common line to map to.
        inside = (h.curStart <= sL && sL < h.curEnd) || (sL === h.curEnd && sL >= this.cur.length);
      } else {
        // A deletion point. Typing at the start of the line below it stays
        // outside, but inserting whole lines there (paste, or Undo of Claude's
        // deletion) or appending at the end of the file joins the hunk, so
        // putting the deleted lines back makes the hunk disappear.
        inside =
          sL === h.curStart &&
          ch.start.col === 0 &&
          (/[\r\n]/.test(ch.text) || sL >= this.cur.length);
      }
      // A file Claude created is one hunk covering the whole file: every edit
      // belongs to it, including typing on the empty line after the last line.
      if (inside || this.isWholeNewFile()) touched.push(i);
    });

    const curEdit = applyEdit(this.cur, ch.start, ch.end, ch.text);
    const lineDelta = curEdit.newCount - curEdit.oldCount;
    const oldLen = this.cur.length;
    this.cur = curEdit.lines;

    if (touched.length === 0) {
      // Outside every hunk: apply the same edit to the baseline.
      const bStart = { line: sL + this.deltaAbove(sL), col: ch.start.col };
      const bEnd = { line: eL + this.deltaAbove(eL), col: ch.end.col };
      this.base = applyEdit(this.base, bStart, bEnd, ch.text).lines;
      for (const h of this.hunkList) {
        if (h.curStart > eL) {
          h.curStart += lineDelta;
          h.curEnd += lineDelta;
          h.baseStart += lineDelta;
          h.baseEnd += lineDelta;
        }
      }
    } else {
      // Inside: merge the touched hunks (and any common lines the edit covers)
      // into one approximate hunk. The baseline does not change.
      const first = this.hunkList[touched[0]];
      const last = this.hunkList[touched[touched.length - 1]];
      const editedEnd = sL < oldLen ? Math.min(eL, oldLen - 1) + 1 : sL;
      const oldCurStart = Math.min(first.curStart, sL);
      const oldCurEnd = Math.max(last.curEnd, editedEnd);
      const baseStart = first.baseStart - (first.curStart - oldCurStart);
      const baseEnd = last.baseEnd + (oldCurEnd - last.curEnd);
      const curEnd = oldCurEnd + lineDelta;
      const merged: Hunk = {
        baseStart,
        baseEnd,
        curStart: oldCurStart,
        curEnd,
        removed: this.base.slice(baseStart, baseEnd),
        added: this.cur.slice(oldCurStart, curEnd),
      };
      const kept: Hunk[] = [];
      this.hunkList.forEach((h, i) => {
        if (i === touched[0]) {
          kept.push(merged);
        } else if (!touched.includes(i)) {
          if (h.curStart >= oldCurEnd) {
            h.curStart += lineDelta;
            h.curEnd += lineDelta;
          }
          kept.push(h);
        }
      });
      this.hunkList = kept;
    }
    this.markChanged(true);
  }

  /** Lines removed minus lines added by every hunk that ends at or above current line `line`. */
  private deltaAbove(line: number): number {
    let d = 0;
    for (const h of this.hunkList) {
      if (h.curEnd <= line) d += h.baseEnd - h.baseStart - (h.curEnd - h.curStart);
    }
    return d;
  }

  // ---------------------------------------------------------------------------
  // Keep (accept) and Undo (reject)

  /** Keep one hunk: copy its new lines into the baseline. */
  accept(index: number): void {
    const h = this.exactHunks()[index];
    if (!h) return;
    const mark = this.beginRecord();
    const next = this.base.slice(0, h.baseStart);
    for (const l of h.added) next.push(l);
    for (let i = h.baseEnd; i < this.base.length; i++) next.push(this.base[i]);
    this.base = next;
    this.endRecord(mark, true);
    this.markChanged(true);
    this.refresh();
  }

  /** Keep every hunk in the file. */
  acceptAll(): void {
    if (linesEqual(this.base, this.cur)) return;
    const mark = this.beginRecord();
    this.base = this.cur;
    this.endRecord(mark, true);
    this.markChanged(true);
    this.refresh();
  }

  /**
   * Undo one hunk. The model does not change here: the caller applies the
   * returned edits to the document, and the resulting change event comes back
   * through `applyUserChanges`, which makes the hunk disappear.
   */
  reject(index: number): RejectOutcome {
    const hunks = this.exactHunks();
    const h = hunks[index];
    if (!h) return { kind: 'none' };
    if (this.isWholeNewFile()) return { kind: 'deleteFile' };
    return { kind: 'edits', edits: [this.rejectEdit(h)] };
  }

  /** Undo every hunk in the file. */
  rejectAll(): RejectOutcome {
    const hunks = this.exactHunks();
    if (hunks.length === 0) return { kind: 'none' };
    if (this.isWholeNewFile()) return { kind: 'deleteFile' };
    return { kind: 'edits', edits: hunks.map((h) => this.rejectEdit(h)).reverse() };
  }

  /** Claude created the file and none of it has been kept yet. */
  isWholeNewFile(): boolean {
    return !this.existed && this.base.length === 0;
  }

  private rejectEdit(h: Hunk): TextChange {
    return {
      start: startOfLine(this.cur, h.curStart),
      end: startOfLine(this.cur, h.curEnd),
      text: h.removed.join(''),
    };
  }

  private markChanged(stale: boolean): void {
    this._version++;
    if (stale) this.stale = true;
  }

  // ---------------------------------------------------------------------------
  // Navigation helpers

  /**
   * Index of the hunk at `line`: the hunk whose current lines contain it, or a
   * deletion-only hunk anchored on it. Returns -1 when there is none.
   */
  hunkIndexAt(line: number): number {
    const hunks = this.hunkList;
    for (let i = 0; i < hunks.length; i++) {
      const h = hunks[i];
      if (h.curStart <= line && line < h.curEnd) return i;
    }
    for (let i = 0; i < hunks.length; i++) {
      const h = hunks[i];
      if (h.curStart === h.curEnd && h.curStart === line) return i;
    }
    return -1;
  }

  /** Index of the hunk to go to from `line` in direction `dir`, wrapping. -1 if there are no hunks. */
  neighbourHunk(line: number, dir: 1 | -1): number {
    const hunks = this.hunkList;
    const n = hunks.length;
    if (n === 0) return -1;
    const at = this.hunkIndexAt(line);
    if (at >= 0) return (at + dir + n) % n;
    if (dir === 1) {
      const i = hunks.findIndex((h) => h.curStart > line);
      return i >= 0 ? i : 0;
    }
    for (let i = n - 1; i >= 0; i--) {
      if (hunks[i].curStart < line) return i;
    }
    return n - 1;
  }
}

export function comparePos(a: Pos, b: Pos): number {
  return a.line !== b.line ? a.line - b.line : a.col - b.col;
}

/**
 * The smallest whole-line change that turns `oldLines` into `newText`, or
 * undefined when they are equal.
 */
export function computeChange(oldLines: readonly string[], newText: string): TextChange | undefined {
  const next = splitLines(newText);
  if (linesEqual(oldLines, next)) return undefined;
  let p = 0;
  const minLen = Math.min(oldLines.length, next.length);
  while (p < minLen && oldLines[p] === next[p]) p++;
  let s = 0;
  while (s < oldLines.length - p && s < next.length - p && oldLines[oldLines.length - 1 - s] === next[next.length - 1 - s]) {
    s++;
  }
  return {
    start: startOfLine(oldLines, p),
    end: startOfLine(oldLines, oldLines.length - s),
    text: next.slice(p, next.length - s).join(''),
  };
}
