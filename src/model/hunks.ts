import { diffArrays } from 'diff';

/**
 * One contiguous change between the baseline and the current text.
 * All ranges are zero-based line indices with an exclusive end.
 * A deletion-only hunk has curStart === curEnd: the removed lines used to sit
 * just before current line `curStart`. An addition-only hunk has
 * baseStart === baseEnd.
 */
export interface Hunk {
  baseStart: number;
  baseEnd: number;
  curStart: number;
  curEnd: number;
  /** Baseline lines this hunk replaces, with their terminators. */
  removed: string[];
  /** Current lines this hunk adds, with their terminators. */
  added: string[];
}

/**
 * Compute the hunks that turn `base` into `cur`.
 *
 * The plan names npm `diff`'s diffLines. We use `diffArrays` from the same
 * package on our own line arrays instead: it runs the same Myers diff, but
 * lets the model split lines exactly the way VS Code numbers them (a lone
 * "\r" is a line break in VS Code, and diffLines does not treat it as one).
 * The common prefix and suffix are trimmed first so a keystroke-sized change
 * in a large file only diffs the region that differs.
 */
export function computeHunks(base: readonly string[], cur: readonly string[]): Hunk[] {
  let pre = 0;
  const minLen = Math.min(base.length, cur.length);
  while (pre < minLen && base[pre] === cur[pre]) pre++;
  let suf = 0;
  while (
    suf < base.length - pre &&
    suf < cur.length - pre &&
    base[base.length - 1 - suf] === cur[cur.length - 1 - suf]
  ) {
    suf++;
  }
  const b = base.slice(pre, base.length - suf);
  const c = cur.slice(pre, cur.length - suf);
  if (b.length === 0 && c.length === 0) return [];
  if (b.length === 0 || c.length === 0) {
    return [
      {
        baseStart: pre,
        baseEnd: pre + b.length,
        curStart: pre,
        curEnd: pre + c.length,
        removed: b,
        added: c,
      },
    ];
  }

  const changes = diffArrays(b, c);
  const hunks: Hunk[] = [];
  let bi = pre;
  let ci = pre;
  let open: Hunk | undefined;
  const close = () => {
    if (open) {
      hunks.push(open);
      open = undefined;
    }
  };
  for (const ch of changes) {
    const value = ch.value as string[];
    const n = value.length;
    if (!ch.added && !ch.removed) {
      close();
      bi += n;
      ci += n;
      continue;
    }
    if (!open) {
      open = { baseStart: bi, baseEnd: bi, curStart: ci, curEnd: ci, removed: [], added: [] };
    }
    if (ch.removed) {
      for (const l of value) open.removed.push(l);
      bi += n;
      open.baseEnd = bi;
    } else {
      for (const l of value) open.added.push(l);
      ci += n;
      open.curEnd = ci;
    }
  }
  close();
  return hunks;
}

/** The line a hunk is anchored to in the current text: where its lens and inset go. */
export function hunkAnchorLine(h: Hunk): number {
  return h.curStart;
}
