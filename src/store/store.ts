import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The baseline store written by the hook script (hook/hook.js). This module
 * mirrors the hook's layout and must stay in step with it. It has no
 * dependency on `vscode`.
 */

export const MAX_REVIEW_BYTES = 2 * 1024 * 1024;

export interface BaselineRecord {
  path: string;
  existed: boolean;
  content: string | null;
  createdAt: string;
  sessionId: string | null;
}

export interface EditEvent {
  /** File name in the events folder. */
  name: string;
  path: string;
  phase: 'pre' | 'post';
  sessionId: string | null;
  contentHash?: string | null;
  /** SHA-256 of the content with every line ending as "\n". */
  contentHashNormalized?: string | null;
  ts: string;
  tool?: string | null;
}

export function reviewHome(): string {
  return process.env.CLAUDE_REVIEW_HOME || path.join(os.homedir(), '.claude-review');
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** SHA-256 of `text` with every line ending as "\n"; matches the hook's contentHashNormalized. */
export function normalizedHash(text: string): string {
  return sha256(text.replace(/\r\n?/g, '\n'));
}

/** Must match keyForPath in hook/hook.js. */
export function keyForPath(absRealPath: string): string {
  return sha256(absRealPath);
}

/** Resolve the real path of a file that may not exist, the same way the hook does (see hook.js realPath). */
export function realPath(filePath: string): string {
  const abs = path.resolve(filePath);
  const tail: string[] = [];
  let current = abs;
  let hops = 0;
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return upperDrive(tail.length ? path.join(real, ...tail.slice().reverse()) : real);
    } catch {
      let link: string | null = null;
      try {
        if (fs.lstatSync(current).isSymbolicLink()) link = fs.readlinkSync(current);
      } catch {
        link = null;
      }
      if (link !== null && hops++ < 40) {
        current = path.resolve(path.dirname(current), link);
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return upperDrive(abs);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function upperDrive(p: string): string {
  return /^[a-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
}

export type ReadResult =
  | { kind: 'missing' }
  | { kind: 'skip'; reason: string }
  | { kind: 'text'; content: string };

/** Read a file the way the hook does: UTF-8 text under 2 MB, BOM dropped. */
export function readReviewable(file: string): ReadResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
  if (!stat.isFile()) return { kind: 'skip', reason: 'not a regular file' };
  if (stat.size > MAX_REVIEW_BYTES) return { kind: 'skip', reason: 'larger than 2 MB' };
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0)) return { kind: 'skip', reason: 'binary' };
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { kind: 'skip', reason: 'not valid UTF-8' };
  }
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  return { kind: 'text', content };
}

export class Store {
  readonly root: string;
  readonly baselinesDir: string;
  readonly eventsDir: string;

  constructor(home = reviewHome()) {
    this.root = path.join(home, 'store');
    this.baselinesDir = path.join(this.root, 'baselines');
    this.eventsDir = path.join(this.root, 'events');
  }

  ensure(): void {
    fs.mkdirSync(this.baselinesDir, { recursive: true });
    fs.mkdirSync(this.eventsDir, { recursive: true });
  }

  baselineFile(key: string): string {
    return path.join(this.baselinesDir, `${key}.json`);
  }

  readBaseline(key: string): BaselineRecord | undefined {
    try {
      return parseBaseline(fs.readFileSync(this.baselineFile(key), 'utf8'));
    } catch {
      return undefined;
    }
  }

  /** Every baseline in the store, keyed by file key. Unreadable files are skipped. */
  readAllBaselines(): Map<string, BaselineRecord> {
    const out = new Map<string, BaselineRecord>();
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.baselinesDir);
    } catch {
      return out;
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const key = name.slice(0, -'.json'.length);
      const rec = this.readBaseline(key);
      if (rec) out.set(key, rec);
    }
    return out;
  }

  writeBaseline(key: string, rec: BaselineRecord): void {
    writeAtomic(this.baselineFile(key), JSON.stringify(rec));
  }

  deleteBaseline(key: string): void {
    try {
      fs.unlinkSync(this.baselineFile(key));
    } catch {
      /* already gone */
    }
  }

  /** Event file names, oldest first (pre before post on a tie). */
  listEventNames(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.eventsDir);
    } catch {
      return [];
    }
    return names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort(compareEventNames);
  }

  readEvent(name: string): EditEvent | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.eventsDir, name), 'utf8'));
      if (!raw || typeof raw.path !== 'string' || (raw.phase !== 'pre' && raw.phase !== 'post')) return undefined;
      return {
        name,
        path: raw.path,
        phase: raw.phase,
        sessionId: raw.sessionId ?? null,
        contentHash: raw.contentHash ?? null,
        contentHashNormalized: raw.contentHashNormalized ?? null,
        ts: typeof raw.ts === 'string' ? raw.ts : name.split('-')[0],
        tool: raw.tool ?? null,
      };
    } catch {
      return undefined;
    }
  }

  deleteEvent(name: string): void {
    try {
      fs.unlinkSync(path.join(this.eventsDir, name));
    } catch {
      /* already gone */
    }
  }

  /** Milliseconds since the epoch encoded in an event file name, or NaN. */
  static eventTime(name: string): number {
    return Number(name.split('.')[0]);
  }
}

function parseBaseline(raw: string): BaselineRecord | undefined {
  const rec = JSON.parse(raw);
  if (!rec || typeof rec.path !== 'string' || typeof rec.existed !== 'boolean') return undefined;
  if (rec.existed && typeof rec.content !== 'string') return undefined;
  return {
    path: rec.path,
    existed: rec.existed,
    content: rec.existed ? rec.content : null,
    createdAt: rec.createdAt ?? new Date(0).toISOString(),
    sessionId: rec.sessionId ?? null,
  };
}

export function compareEventNames(a: string, b: string): number {
  const ta = a.split('-')[0];
  const tb = b.split('-')[0];
  if (ta !== tb) return ta < tb ? -1 : 1;
  const pa = a.endsWith('-pre.json') ? 0 : 1;
  const pb = b.endsWith('-pre.json') ? 0 : 1;
  return pa - pb || (a < b ? -1 : a > b ? 1 : 0);
}

export function writeAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
