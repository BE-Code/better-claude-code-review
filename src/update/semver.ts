// Semantic versions (semver.org 2.0.0): parse and compare. No vscode import.

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release identifiers ("beta.2" is ["beta", "2"]); empty for a release. */
  pre: string[];
}

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Parse "1.2.3", "v1.2.3", "1.2.3-beta.1+build.5". Undefined if it is not a version. */
export function parseSemVer(text: string): SemVer | undefined {
  const m = SEMVER.exec(text.trim());
  if (!m) return undefined;
  const nums = [m[1], m[2], m[3]].map(Number);
  if (!nums.every(Number.isSafeInteger)) return undefined;
  return { major: nums[0], minor: nums[1], patch: nums[2], pre: m[4] ? m[4].split('.') : [] };
}

/** Negative if a < b, 0 if equal in precedence (build metadata is ignored), positive if a > b. */
export function compareSemVer(a: SemVer, b: SemVer): number {
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  // A release ranks above its pre-releases.
  if (!a.pre.length || !b.pre.length) return (a.pre.length ? -1 : 0) + (b.pre.length ? 1 : 0);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1; // numeric identifiers rank below alphanumeric ones
    return x < y ? -1 : 1;
  }
  return 0;
}

/** compareSemVer on strings. Throws if either is not a version. */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa) throw new Error(`Not a version: ${a}`);
  if (!pb) throw new Error(`Not a version: ${b}`);
  return compareSemVer(pa, pb);
}

/** "v1.2.3" to "1.2.3". */
export function stripV(tag: string): string {
  return tag.trim().replace(/^v/, '');
}
