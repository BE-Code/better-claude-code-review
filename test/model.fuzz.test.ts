import { describe, expect, it } from 'vitest';
import { splitLines } from '../src/model/lines';
import { computeChange, ReviewFile, TextChange } from '../src/model/reviewFile';

/** Small deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

const WORDS = ['a', 'b', 'foo', 'bar', '', 'x y', '}', '{'];

function randomText(r: () => number, eol: string): string {
  const n = Math.floor(r() * 8);
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(WORDS[Math.floor(r() * WORDS.length)]);
  return lines.join(eol) + (r() < 0.7 && n > 0 ? eol : '');
}

/** Convert a VS Code position to an offset in `text`, the slow obvious way. */
function offsetAt(text: string, line: number, col: number): number {
  const lines = splitLines(text);
  let off = 0;
  for (let i = 0; i < line && i < lines.length; i++) off += lines[i].length;
  return off + col;
}

function randomChange(r: () => number, text: string, eol: string): TextChange {
  const lines = splitLines(text);
  const lineCount = lines.length + (text === '' || /[\r\n]$/.test(text) ? 1 : 0);
  const pos = () => {
    const line = Math.floor(r() * lineCount);
    const content = (lines[line] ?? '').replace(/\r?\n$|\r$/, '');
    return { line, col: Math.floor(r() * (content.length + 1)) };
  };
  let a = pos();
  let b = r() < 0.5 ? a : pos();
  if (a.line > b.line || (a.line === b.line && a.col > b.col)) [a, b] = [b, a];
  const inserts = ['', 'z', eol, `q${eol}`, `${eol}w${eol}`];
  return { start: a, end: b, text: inserts[Math.floor(r() * inserts.length)] };
}

const TRACE = Number(process.env.TRACE ?? 0);
describe('ReviewFile fuzz', () => {
  for (const eol of ['\n', '\r\n']) {
    it(`keeps the current text exact and Undo All always restores the baseline (${JSON.stringify(eol)})`, () => {
      for (let seed = 1; seed <= 400; seed++) {
        const r = rng(seed);
        const baseline = randomText(r, eol);
        const f = new ReviewFile({ path: '/f', existed: true, baseline, current: baseline });
        let text = baseline;
        for (let step = 0; step < 12; step++) {
          const roll = r();
          if (roll < 0.25) {
            text = randomText(r, eol);
            f.applyClaudeText(text);
          } else if (roll < 0.8) {
            const ch = randomChange(r, text, eol);
            const s = offsetAt(text, ch.start.line, ch.start.col);
            const e = offsetAt(text, ch.end.line, ch.end.col);
            text = text.slice(0, s) + ch.text + text.slice(e);
            if (seed === TRACE) console.log('change', JSON.stringify(ch));
            f.applyUserChanges([ch]);
            if (r() < 0.5) f.refresh();
          } else if (roll < 0.9) {
            const hunks = f.exactHunks();
            if (hunks.length) f.accept(Math.floor(r() * hunks.length));
          } else {
            const hunks = f.exactHunks();
            if (hunks.length) {
              const out = f.reject(Math.floor(r() * hunks.length));
              if (out.kind === 'edits') {
                f.applyUserChanges(out.edits, { reject: true });
                text = f.currentText();
              }
            }
          }
          if (seed === TRACE) console.log(step, roll.toFixed(2), JSON.stringify(f.baselineLines), JSON.stringify(f.currentLines), JSON.stringify(f.hunks));
          expect(f.currentText(), `seed ${seed} step ${step}`).toBe(text);
        }
        const savedBase = f.baselineText();
        const out = f.rejectAll();
        if (out.kind === 'edits') f.applyUserChanges(out.edits, { reject: true });
        expect(f.currentText(), `seed ${seed}`).toBe(savedBase);
        expect(JSON.stringify(f.currentLines), `seed ${seed}`).toBe(JSON.stringify(f.baselineLines));
        expect(f.isResolved()).toBe(true);
      }
    });
  }
});

describe('ReviewFile undo history fuzz', () => {
  it('Undo and Redo walk back and forth through exactly the recorded states', () => {
    let checked = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed * 7919);
      const eol = r() < 0.5 ? '\n' : '\r\n';
      const baseline = randomText(r, eol);
      const f = new ReviewFile({ path: '/f', existed: true, baseline, current: baseline });
      // States as VS Code's undo stack would see them: one per change event.
      const states: { text: string; base: string }[] = [{ text: f.currentText(), base: f.baselineText() }];
      for (let step = 0; step < 10; step++) {
        const roll = r();
        const before = f.currentText();
        if (roll < 0.3) {
          f.applyClaudeText(randomText(r, eol));
        } else if (roll < 0.85) {
          f.applyUserChanges([randomChange(r, before, eol)]);
          f.refresh();
        } else {
          const hunks = f.exactHunks();
          if (!hunks.length) continue;
          const out = f.reject(Math.floor(r() * hunks.length));
          if (out.kind !== 'edits') continue;
          f.applyUserChanges(out.edits, { reject: true });
        }
        if (f.currentText() === before) continue; // VS Code records no undo step for a no-op
        states.push({ text: f.currentText(), base: f.baselineText() });
      }
      const undoTo = (text: string, kind: 'undo' | 'redo') => {
        const ch = computeChange(f.currentLines, text);
        if (ch) f.applyUserChanges([ch], { undo: kind });
        f.refresh();
      };
      for (let i = states.length - 2; i >= 0; i--) {
        undoTo(states[i].text, 'undo');
        expect(f.baselineText(), `seed ${seed} undo to ${i}`).toBe(states[i].base);
        checked++;
      }
      for (let i = 1; i < states.length; i++) {
        undoTo(states[i].text, 'redo');
        expect(f.baselineText(), `seed ${seed} redo to ${i}`).toBe(states[i].base);
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});
