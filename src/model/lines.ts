/**
 * Line utilities shared by the review model.
 *
 * A text is held as an array of lines where each entry keeps its own line
 * terminator ("\n", "\r\n" or a lone "\r"). Only the last line may lack a
 * terminator. The empty text is the empty array.
 *
 * This matches VS Code's line numbering: line N of the array is line N of the
 * document. When the text ends with a terminator, VS Code shows one more empty
 * line at index `lines.length`; positions on it are only valid at column 0.
 */

export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 /* \n */) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (c === 13 /* \r */) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 10) {
        i++;
      }
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < len) {
    out.push(text.slice(start));
  }
  return out;
}

export function joinLines(lines: readonly string[]): string {
  return lines.join('');
}

/** Length of the line terminator at the end of `line` (0, 1 or 2). */
export function eolLength(line: string): number {
  const n = line.length;
  if (n === 0) return 0;
  const last = line.charCodeAt(n - 1);
  if (last === 10) {
    return n >= 2 && line.charCodeAt(n - 2) === 13 ? 2 : 1;
  }
  return last === 13 ? 1 : 0;
}

/** The line without its terminator. */
export function lineContent(line: string): string {
  return line.slice(0, line.length - eolLength(line));
}

export function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** A position in VS Code terms: zero-based line, column in UTF-16 units, excluding the terminator. */
export interface Pos {
  line: number;
  col: number;
}

/**
 * The position just after line `idx - 1`, that is, the start of line `idx`.
 * When `idx` is past the last line and that line has no terminator, this is the
 * end of the last line instead, because VS Code has no line `idx` then.
 */
export function startOfLine(lines: readonly string[], idx: number): Pos {
  if (idx > 0 && idx >= lines.length) {
    const last = lines[lines.length - 1];
    if (eolLength(last) === 0) {
      return { line: lines.length - 1, col: last.length };
    }
    return { line: lines.length, col: 0 };
  }
  return { line: idx, col: 0 };
}

/**
 * Replace the range [start, end) of the text held in `lines` with `text`.
 * Returns the new array (the input is not modified) and how many lines the
 * edit replaced and produced, which callers use to shift line ranges.
 */
export function applyEdit(
  lines: readonly string[],
  start: Pos,
  end: Pos,
  text: string,
): { lines: string[]; firstLine: number; oldCount: number; newCount: number } {
  start = clampPos(lines, start);
  end = clampPos(lines, end);
  const sL = start.line;
  const eL = end.line;
  const prefix = sL < lines.length ? lineContentPrefix(lines[sL], start.col) : '';
  const suffix = eL < lines.length ? lines[eL].slice(clampCol(lines[eL], end.col)) : '';
  const replacedFrom = Math.min(sL, lines.length);
  const replacedTo = Math.min(eL, lines.length - 1); // inclusive
  const oldCount = Math.max(0, replacedTo - replacedFrom + 1);
  const produced = splitLines(prefix + text + suffix);
  const out = lines.slice(0, replacedFrom);
  for (const l of produced) out.push(l);
  for (let i = replacedFrom + oldCount; i < lines.length; i++) out.push(lines[i]);
  return { lines: out, firstLine: replacedFrom, oldCount, newCount: produced.length };
}

/** Clamp a position past the end of the text to the end of the text. */
function clampPos(lines: readonly string[], p: Pos): Pos {
  if (p.line < lines.length) return p;
  return startOfLine(lines, lines.length);
}

function clampCol(line: string, col: number): number {
  return Math.min(col, line.length - eolLength(line));
}

function lineContentPrefix(line: string, col: number): string {
  return line.slice(0, clampCol(line, col));
}

/**
 * Fast non-cryptographic 53-bit hash (cyrb53) over the text held in `lines`.
 * The model only uses it to recognise texts it has seen before.
 */
export function hashLines(lines: readonly string[]): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  let total = 0;
  for (const line of lines) {
    total += line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const h = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `${total}:${h.toString(36)}`;
}
