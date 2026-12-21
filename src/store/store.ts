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

/** A file event: Claude is about to change a file (pre), or has changed it (post). */
export interface EditEvent {
  kind: 'file';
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

/** A Bash or PowerShell command is about to run in `repoRoot`: its changes may reach open documents before their post events. */
export interface BashPreEvent {
  kind: 'bash-pre';
  name: string;
  repoRoot: string;
  toolUseId: string;
  sessionId: string | null;
  ts: string;
}

/** The command has finished, and the post events for the files it changed are written. */
export interface BashPostEvent {
  kind: 'bash-post';
  name: string;
  repoRoot: string;
  toolUseId: string;
  ts: string;
}

/** The command changed more files than the limit; those without a review already were left out. */
export interface BashTooManyEvent {
  kind: 'bash-too-many';
  name: string;
  repoRoot: string;
  toolUseId: string;
  count: number;
  command: string | null;
  ts: string;
}

export type BashEvent = BashPreEvent | BashPostEvent | BashTooManyEvent;
export type StoreEvent = EditEvent | BashEvent;

/** The Bash settings the hook reads from <reviewHome>/config.json. */
export interface HookConfig {
  bash: { enabled: boolean; maxFiles: number };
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
    const code = (err as NodeJS.ErrnoException).code;
    // ENOTDIR: a folder on the path is now a file.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'skip', reason: `cannot read (${code ?? err})` };
  }
  if (!stat.isFile()) return { kind: 'skip', reason: 'not a regular file' };
  if (stat.size > MAX_REVIEW_BYTES) return { kind: 'skip', reason: 'larger than 2 MB' };
  return reviewableText(fs.readFileSync(file));
}

/**
 * The checks readReviewable applies, on bytes already in memory: at most
 * 2 MB, no NUL bytes, valid UTF-8, BOM dropped. Must match reviewableText in
 * hook/hook.js.
 */
export function reviewableText(bytes: Uint8Array): Exclude<ReadResult, { kind: 'missing' }> {
  if (bytes.length > MAX_REVIEW_BYTES) return { kind: 'skip', reason: 'larger than 2 MB' };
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
  /** Settings for the hook, copied from VS Code's. */
  readonly configFile: string;
  readonly hookLog: string;

  constructor(readonly home = reviewHome()) {
    this.configFile = path.join(home, 'config.json');
    this.hookLog = path.join(home, 'hook.log');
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

  readEvent(name: string): StoreEvent | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.eventsDir, name), 'utf8'));
      if (!raw) return undefined;
      const ts = typeof raw.ts === 'string' ? raw.ts : name.split('-')[0];
      if (raw.kind === 'bash-pre' || raw.kind === 'bash-post' || raw.kind === 'bash-too-many') {
        if (typeof raw.repoRoot !== 'string' || typeof raw.toolUseId !== 'string') return undefined;
        const common = { name, repoRoot: raw.repoRoot, toolUseId: raw.toolUseId, ts };
        if (raw.kind === 'bash-pre') return { kind: 'bash-pre', ...common, sessionId: raw.sessionId ?? null };
        if (raw.kind === 'bash-post') return { kind: 'bash-post', ...common };
        return {
          kind: 'bash-too-many',
          ...common,
          count: typeof raw.count === 'number' ? raw.count : 0,
          command: typeof raw.command === 'string' ? raw.command : null,
        };
      }
      if (typeof raw.path !== 'string' || (raw.phase !== 'pre' && raw.phase !== 'post')) return undefined;
      return {
        kind: 'file',
        name,
        path: raw.path,
        phase: raw.phase,
        sessionId: raw.sessionId ?? null,
        contentHash: raw.contentHash ?? null,
        contentHashNormalized: raw.contentHashNormalized ?? null,
        ts,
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

  /**
   * Write the hook's settings if they differ from what is there, so several
   * windows do not keep rewriting the file. Returns true if it wrote.
   */
  writeConfig(config: HookConfig): boolean {
    const text = JSON.stringify(config, null, 2) + '\n';
    try {
      if (fs.readFileSync(this.configFile, 'utf8') === text) return false;
    } catch {
      /* missing or unreadable: write it */
    }
    writeAtomic(this.configFile, text);
    return true;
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

/**
 * Event file names in time order. On a tie: a Bash window opens first, then
 * file pre events, then everything else, and a Bash window closes last.
 */
export function compareEventNames(a: string, b: string): number {
  const ta = a.split('-')[0];
  const tb = b.split('-')[0];
  if (ta !== tb) return ta < tb ? -1 : 1;
  return eventRank(a) - eventRank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function eventRank(name: string): number {
  if (name.endsWith('-bash-pre.json')) return 0;
  if (name.endsWith('-pre.json')) return 1;
  if (name.endsWith('-bash-post.json')) return 3;
  return 2;
}

export function writeAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
