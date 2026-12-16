import { describe, expect, it } from 'vitest';
import { computeHunks } from '../src/model/hunks';
import { applyEdit, splitLines } from '../src/model/lines';
import { computeChange, RejectOutcome, ReviewFile, TextChange } from '../src/model/reviewFile';

/** Build a file with Claude's edit already applied. */
function claudeEdit(baseline: string, after: string, existed = true): ReviewFile {
  const f = new ReviewFile({ path: '/x.ts', existed, baseline: existed ? baseline : null, current: existed ? baseline : '' });
  f.applyClaudeText(after);
  return f;
}

/** Carry out a reject the way the extension does: apply the edits, which come back as a change event. */
function doReject(f: ReviewFile, outcome: RejectOutcome): void {
  if (outcome.kind !== 'edits') throw new Error(`expected edits, got ${outcome.kind}`);
  f.applyUserChanges(outcome.edits, { reject: true });
  f.refresh();
}

/** Type `text` at (line, col). */
function type(f: ReviewFile, line: number, col: number, text: string): void {
  f.applyUserChanges([{ start: { line, col }, end: { line, col }, text }]);
}

/** Replace the whole document as VS Code's Undo (or Redo) would, using the smallest change. */
function undoTo(f: ReviewFile, text: string, kind: 'undo' | 'redo' = 'undo'): void {
  const ch = computeChange(f.currentLines, text);
  if (ch) f.applyUserChanges([ch], { undo: kind });
  f.refresh();
}

const L = (...lines: string[]) => lines.map((l) => l + '\n').join('');

describe('lines', () => {
  it('splits keeping terminators, including CRLF and lone CR', () => {
    expect(splitLines('a\nb\r\nc\rd')).toEqual(['a\n', 'b\r\n', 'c\r', 'd']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('\n')).toEqual(['\n']);
  });

  it('applies edits with VS Code coordinates', () => {
    const lines = splitLines('abc\ndef\n');
    // Delete the newline between abc and def.
    expect(applyEdit(lines, { line: 0, col: 3 }, { line: 1, col: 0 }, '').lines).toEqual(['abcdef\n']);
    // Insert at the empty last line.
    expect(applyEdit(lines, { line: 2, col: 0 }, { line: 2, col: 0 }, 'x').lines).toEqual(['abc\n', 'def\n', 'x']);
    // CRLF: columns exclude the terminator.
    const crlf = splitLines('ab\r\ncd\r\n');
    expect(applyEdit(crlf, { line: 0, col: 2 }, { line: 1, col: 0 }, '').lines).toEqual(['abcd\r\n']);
  });
});

describe('computeHunks', () => {
  it('uses exclusive ends and groups replacements', () => {
    const h = computeHunks(splitLines(L('a', 'b', 'c')), splitLines(L('a', 'B', 'c', 'd')));
    expect(h).toEqual([
      { baseStart: 1, baseEnd: 2, curStart: 1, curEnd: 2, removed: ['b\n'], added: ['B\n'] },
      { baseStart: 3, baseEnd: 3, curStart: 3, curEnd: 4, removed: [], added: ['d\n'] },
    ]);
  });
});

describe('ReviewFile', () => {
  it('Claude edits once, user keeps every hunk: baseline is dropped', () => {
    const f = claudeEdit(L('a', 'b', 'c', 'd', 'e'), L('a', 'B', 'c', 'd', 'E', 'f'));
    expect(f.exactHunks()).toHaveLength(2);
    f.accept(0);
    expect(f.exactHunks()).toHaveLength(1);
    expect(f.isResolved()).toBe(false);
    f.accept(0);
    expect(f.exactHunks()).toHaveLength(0);
    expect(f.isResolved()).toBe(true);
  });

  it('Claude edits, user rejects one hunk and keeps another', () => {
    const f = claudeEdit(L('a', 'b', 'c', 'd', 'e'), L('a', 'B', 'c', 'd', 'E'));
    doReject(f, f.reject(0));
    expect(f.currentText()).toBe(L('a', 'b', 'c', 'd', 'E'));
    expect(f.exactHunks()).toHaveLength(1);
    f.accept(0);
    expect(f.isResolved()).toBe(true);
    expect(f.baselineText()).toBe(L('a', 'b', 'c', 'd', 'E'));
  });

  it('user types inside an added hunk: hunk stays and includes the typing', () => {
    const f = claudeEdit(L('a', 'c'), L('a', 'b', 'c'));
    type(f, 1, 1, 'XY');
    f.refresh();
    const h = f.exactHunks();
    expect(h).toHaveLength(1);
    expect(h[0].added).toEqual(['bXY\n']);
    expect(f.baselineText()).toBe(L('a', 'c'));
  });

  it('user types above, below and between hunks: no new hunks appear', () => {
    const f = claudeEdit(L('1', '2', '3', '4', '5', '6', '7'), L('1', '2', 'X', '4', '5', 'Y', '7'));
    expect(f.exactHunks()).toHaveLength(2);
    // Several edits before a refresh exercise the shifted approximation.
    type(f, 0, 0, 'top\n'); // above
    type(f, 8, 0, 'bottom\n'); // below (document now has 8 lines + empty last)
    type(f, 4, 1, '!'); // between: line "4"
    type(f, 5, 0, 'mid\n'); // between: new line before "5"
    f.refresh();
    const h = f.exactHunks();
    expect(h).toHaveLength(2);
    expect(h.map((x) => x.added)).toEqual([['X\n'], ['Y\n']]);
    expect(f.baselineText()).toBe(L('top', '1', '2', '3', '4!', 'mid', '5', '6', '7', 'bottom'));
  });

  it('typing between hunks gives the same result with or without intermediate refreshes', () => {
    const base = L('1', '2', '3', '4', '5', '6', '7', '8');
    const after = L('1', 'A', '3', '4', '6', 'B', '7', '8');
    const edits: TextChange[] = [
      { start: { line: 3, col: 0 }, end: { line: 3, col: 0 }, text: 'z' },
      { start: { line: 0, col: 1 }, end: { line: 0, col: 1 }, text: '\nnew' },
      { start: { line: 8, col: 0 }, end: { line: 8, col: 1 }, text: '' },
    ];
    const a = claudeEdit(base, after);
    const b = claudeEdit(base, after);
    for (const e of edits) {
      a.applyUserChanges([e]);
      b.applyUserChanges([e]);
      b.refresh();
    }
    a.refresh();
    expect(a.baselineText()).toBe(b.baselineText());
    expect(a.currentText()).toBe(b.currentText());
    expect(a.exactHunks()).toEqual(b.exactHunks());
  });

  it('Claude edits again after a partial review: baseline is kept, new changes join the old ones', () => {
    const f = claudeEdit(L('a', 'b', 'c', 'd'), L('A', 'b', 'C', 'd'));
    f.accept(0); // keep A
    expect(f.baselineText()).toBe(L('A', 'b', 'c', 'd'));
    f.applyClaudeText(L('A', 'b', 'C', 'D'));
    const h = f.exactHunks();
    expect(h.map((x) => [x.removed, x.added])).toEqual([[['c\n', 'd\n'], ['C\n', 'D\n']]]);
  });

  it('new file rejected: model reports delete file; accepted: baseline dropped', () => {
    const f = claudeEdit('', L('hello', 'world'), false);
    const h = f.exactHunks();
    expect(h).toHaveLength(1);
    expect(h[0].curStart).toBe(0);
    expect(f.reject(0)).toEqual({ kind: 'deleteFile' });
    expect(f.rejectAll()).toEqual({ kind: 'deleteFile' });

    const g = claudeEdit('', L('hello', 'world'), false);
    g.accept(0);
    expect(g.isResolved()).toBe(true);
  });

  it('typing inside a new file keeps it as one hunk', () => {
    const f = claudeEdit('', L('hello'), false);
    type(f, 1, 0, 'more');
    f.refresh();
    expect(f.exactHunks()).toHaveLength(1);
    expect(f.reject(0)).toEqual({ kind: 'deleteFile' });
  });

  for (const [where, base, after, curStart] of [
    ['start', L('a', 'b', 'c'), L('c'), 0],
    ['middle', L('a', 'b', 'c', 'd'), L('a', 'd'), 1],
    ['end', L('a', 'b', 'c'), L('a'), 1],
  ] as const) {
    it(`deletion-only hunk at the ${where} of a file can be rejected and undone`, () => {
      const f = claudeEdit(base, after);
      const h = f.exactHunks();
      expect(h).toHaveLength(1);
      expect(h[0].curStart).toBe(curStart);
      expect(h[0].curEnd).toBe(curStart);
      expect(f.hunkIndexAt(curStart)).toBe(0);
      doReject(f, f.reject(0));
      expect(f.currentText()).toBe(base);
      expect(f.isResolved()).toBe(true);
      undoTo(f, after);
      expect(f.exactHunks()).toHaveLength(1);
      expect(f.baselineText()).toBe(base);
    });

    it(`deletion-only hunk at the ${where}: keeping it drops the baseline`, () => {
      const f = claudeEdit(base, after);
      f.accept(0);
      expect(f.isResolved()).toBe(true);
    });
  }

  it('typing at the start of the line below a deletion stays outside the hunk', () => {
    const f = claudeEdit(L('a', 'b', 'c'), L('a', 'c'));
    type(f, 1, 0, 'x');
    f.refresh();
    const h = f.exactHunks();
    expect(h).toEqual([{ baseStart: 1, baseEnd: 2, curStart: 1, curEnd: 1, removed: ['b\n'], added: [] }]);
    expect(f.baselineText()).toBe(L('a', 'b', 'xc'));
  });

  it('edit that spans the boundary of a hunk counts as inside', () => {
    const f = claudeEdit(L('a', 'b', 'c', 'd'), L('a', 'B', 'c', 'd'));
    // Delete from the middle of "B" to the middle of "c" (common line).
    f.applyUserChanges([{ start: { line: 1, col: 1 }, end: { line: 2, col: 0 }, text: '' }]);
    f.refresh();
    expect(f.baselineText()).toBe(L('a', 'b', 'c', 'd'));
    expect(f.currentText()).toBe(L('a', 'Bc', 'd'));
    expect(f.exactHunks()).toHaveLength(1);

    // Joining a common line onto the first line of an added hunk is inside too.
    const g = claudeEdit(L('a', 'c'), L('a', 'B', 'c'));
    g.applyUserChanges([{ start: { line: 0, col: 1 }, end: { line: 1, col: 0 }, text: '' }]);
    g.refresh();
    expect(g.baselineText()).toBe(L('a', 'c'));
    expect(g.exactHunks().map((h) => [h.removed, h.added])).toEqual([[['a\n'], ['aB\n']]]);
  });

  it('undo after a reject restores the hunk, redo removes it again', () => {
    const f = claudeEdit(L('a', 'b', 'c'), L('a', 'B', 'c'));
    const before = f.currentText();
    doReject(f, f.reject(0));
    expect(f.isResolved()).toBe(true);
    undoTo(f, before);
    expect(f.exactHunks()).toHaveLength(1);
    expect(f.baselineText()).toBe(L('a', 'b', 'c'));
    undoTo(f, L('a', 'b', 'c'), 'redo');
    expect(f.isResolved()).toBe(true);
  });

  it('undo after a reject keeps a hunk accepted in between', () => {
    const f = claudeEdit(L('a', 'b', 'c', 'd'), L('A', 'b', 'c', 'D'));
    const before = f.currentText();
    doReject(f, f.reject(0));
    f.accept(0); // keep D
    undoTo(f, before);
    const h = f.exactHunks();
    expect(h.map((x) => x.added)).toEqual([['A\n']]);
    expect(f.baselineText()).toBe(L('a', 'b', 'c', 'D'));
  });

  it('undo of typing outside hunks undoes it in the baseline too', () => {
    const f = claudeEdit(L('a', 'b', 'c'), L('a', 'B', 'c'));
    const before = f.currentText();
    type(f, 2, 1, '!');
    f.refresh();
    undoTo(f, before);
    expect(f.baselineText()).toBe(L('a', 'b', 'c'));
    expect(f.exactHunks()).toHaveLength(1);
  });

  it('undo of Claude edits counts as the user touching the hunks', () => {
    const base = L('a', 'b', 'c', 'd');
    const f = claudeEdit(base, L('a', 'X', 'd'));
    undoTo(f, base);
    expect(f.isResolved()).toBe(true);
    expect(f.baselineText()).toBe(base);
  });

  it('undo of typing after a reject removes the typing from the baseline (review finding)', () => {
    const f = claudeEdit(L('a', 'b', 'c', 'd'), L('A', 'b', 'c', 'D'));
    doReject(f, f.reject(0));
    const afterReject = f.currentText();
    type(f, 2, 1, 'zz');
    f.refresh();
    expect(f.baselineText()).toBe(L('a', 'b', 'czz', 'd'));
    undoTo(f, afterReject);
    expect(f.baselineText()).toBe(L('a', 'b', 'c', 'd'));
    expect(f.exactHunks().map((h) => h.added)).toEqual([['D\n']]);
  });

  it('undo then redo of a Claude edit shows it again instead of accepting it (review finding)', () => {
    const f = claudeEdit(L('1', '2', '3', '4', '5', '6'), L('ONE', '2', '3', '4', '5', '6'));
    const first = f.currentText();
    f.applyClaudeText(L('ONE', '2', '3', '4', '5', 'SIX'));
    const second = f.currentText();
    undoTo(f, first);
    expect(f.exactHunks()).toHaveLength(1);
    undoTo(f, second, 'redo');
    expect(f.baselineText()).toBe(L('1', '2', '3', '4', '5', '6'));
    expect(f.exactHunks()).toHaveLength(2);
  });

  it('a Keep survives an Undo across it', () => {
    const f = claudeEdit(L('a', 'b', 'c'), L('A', 'b', 'C'));
    const before = f.currentText();
    type(f, 1, 1, '!');
    f.accept(0); // keep A
    undoTo(f, before);
    expect(f.baselineText().startsWith('A\n')).toBe(true);
  });

  it('normalises mixed line endings in the baseline to the document', () => {
    const f = new ReviewFile({ path: '/x', existed: true, baseline: 'a\r\nb\nc\r\n', current: 'a\r\nb\r\nC\r\n' });
    expect(f.normalizeBaselineEol('\r\n')).toBe(true);
    expect(f.baselineText()).toBe('a\r\nb\r\nc\r\n');
    expect(f.exactHunks().map((h) => h.added)).toEqual([['C\r\n']]);
    expect(f.normalizeBaselineEol('\r\n')).toBe(false);
  });

  it('reject all restores the baseline', () => {
    const base = L('a', 'b', 'c', 'd', 'e');
    const f = claudeEdit(base, L('A', 'b', 'd', 'e', 'f'));
    expect(f.exactHunks().length).toBeGreaterThan(1);
    doReject(f, f.rejectAll());
    expect(f.currentText()).toBe(base);
    expect(f.isResolved()).toBe(true);
  });

  it('handles CRLF line endings', () => {
    const base = 'a\r\nb\r\nc\r\n';
    const f = claudeEdit(base, 'a\r\nB\r\nc\r\nd\r\n');
    expect(f.exactHunks()).toHaveLength(2);
    // Type on the common line "c" (columns exclude \r\n).
    type(f, 2, 1, '!');
    f.refresh();
    expect(f.baselineText()).toBe('a\r\nb\r\nc!\r\n');
    doReject(f, f.reject(0));
    expect(f.currentText()).toBe('a\r\nb\r\nc!\r\nd\r\n');
    f.accept(0);
    expect(f.isResolved()).toBe(true);
  });

  it('handles a file with no final newline', () => {
    const f = claudeEdit('a\nb', 'a\nb\nc');
    const h = f.exactHunks();
    expect(h.map((x) => [x.removed, x.added])).toEqual([[['b'], ['b\n', 'c']]]);
    doReject(f, f.reject(0));
    expect(f.currentText()).toBe('a\nb');
    expect(f.isResolved()).toBe(true);

    // Rejecting a deletion of the unterminated last line puts it back.
    const g = claudeEdit('a\nb', 'a\n');
    doReject(g, g.reject(0));
    expect(g.currentText()).toBe('a\nb');
    // Typing at the end, after the unterminated last line, stays outside.
    const k = claudeEdit('a\nb', 'A\nb');
    type(k, 1, 1, 'c');
    k.refresh();
    expect(k.baselineText()).toBe('a\nbc');
    expect(k.exactHunks()).toHaveLength(1);
  });

  it('navigates between hunks with wrapping', () => {
    const f = claudeEdit(L('1', '2', '3', '4', '5', '6'), L('1', 'X', '3', '4', 'Y', '6'));
    expect(f.hunkIndexAt(1)).toBe(0);
    expect(f.hunkIndexAt(2)).toBe(-1);
    expect(f.neighbourHunk(0, 1)).toBe(0);
    expect(f.neighbourHunk(2, 1)).toBe(1);
    expect(f.neighbourHunk(4, 1)).toBe(0); // wraps from the last hunk
    expect(f.neighbourHunk(1, -1)).toBe(1); // wraps from the first hunk
    expect(f.neighbourHunk(3, -1)).toBe(0);
  });
});
