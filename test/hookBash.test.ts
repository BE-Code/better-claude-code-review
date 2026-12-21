import { spawnSync, SpawnSyncReturns } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ReviewFile } from '../src/model/reviewFile';
import { BaselineRecord, EditEvent, keyForPath, realPath, sha256, Store, StoreEvent } from '../src/store/store';

const HOOK = path.resolve(__dirname, '../hook/hook.js');

let home: string;
let repo: string;
let gitConfig: string;
let ids = 0;
/** Set by a test that makes a repository; checked by checkRepo and after the test. */
let guard: { gitHash: string; staged: string; stash: string } | undefined;

/** Git with no system or global config, so the machine's settings cannot change the results. */
function env(extra: Record<string, string> = {}) {
  return { ...process.env, CLAUDE_REVIEW_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig, ...extra };
}

function git(args: string[], cwd = repo): string {
  const res = spawnSync('git', args, { cwd, env: env({ GIT_OPTIONAL_LOCKS: '0' }), encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

function runHook(phase: string, input: unknown): SpawnSyncReturns<string> {
  const res = spawnSync(process.execPath, [HOOK, phase], { input: JSON.stringify(input), env: env(), encoding: 'utf8' });
  expect(res.status).toBe(0);
  expect(res.stdout).toBe('');
  expect(res.stderr).toBe('');
  return res;
}

function bashInput(id: string, command = 'true', extra: Record<string, unknown> = {}) {
  return { session_id: 's1', cwd: repo, tool_name: 'Bash', tool_use_id: id, tool_input: { command, ...extra } };
}

/** What Claude Code does for one Bash call: pre hook, the command (here a function), post hook. */
function bash(fn: () => void, opts: { id?: string; event?: string; command?: string } = {}) {
  const id = opts.id ?? `toolu_${++ids}`;
  const input = bashInput(id, opts.command);
  runHook('pre', { ...input, hook_event_name: 'PreToolUse' });
  fn();
  runHook('post', { ...input, hook_event_name: opts.event ?? 'PostToolUse', tool_response: { stdout: '', stderr: '' } });
  return id;
}

const f = (name: string) => path.join(repo, name);
const write = (name: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(f(name)), { recursive: true });
  fs.writeFileSync(f(name), content);
};
const store = () => new Store(home);
const baseline = (name: string): BaselineRecord | undefined => store().readBaseline(keyForPath(realPath(f(name))));
const events = (): StoreEvent[] => store().listEventNames().map((n) => store().readEvent(n)!);
const postsFor = (name: string) =>
  events().filter((e): e is EditEvent => e.kind === 'file' && e.phase === 'post' && e.path === realPath(f(name)));
const hookLog = () => (fs.existsSync(path.join(home, 'hook.log')) ? fs.readFileSync(path.join(home, 'hook.log'), 'utf8') : '');

/** SHA-256 over every file under .git, with its relative path. */
function hashGitDir(): string {
  const h = crypto.createHash('sha256');
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else {
        h.update(path.relative(repo, p) + '\0');
        h.update(st.isSymbolicLink() ? fs.readlinkSync(p) : fs.readFileSync(p));
      }
    }
  };
  walk(path.join(repo, '.git'));
  return h.digest('hex');
}

/** Remember the repository's state, to check later that the hook changed none of it. */
function guardRepo() {
  guard = { gitHash: hashGitDir(), staged: git(['diff', '--cached', '--name-status']), stash: git(['stash', 'list']) };
}

/**
 * Every file under .git is byte for byte as it was, and so are the staged
 * changes and the stash. (The rest of `git status` follows from the working
 * tree, which the simulated commands change on purpose.)
 */
function checkRepo(label = '') {
  if (!guard) return;
  // Read with GIT_OPTIONAL_LOCKS=0 and after the hash, so reading writes nothing.
  expect(hashGitDir(), `.git changed ${label}`).toBe(guard.gitHash);
  expect(git(['diff', '--cached', '--name-status']), `staged changes ${label}`).toBe(guard.staged);
  expect(git(['stash', 'list']), `stash ${label}`).toBe(guard.stash);
}

function makeRepo(opts: { commit?: boolean } = {}) {
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  write('.gitignore', 'ignored/\n*.log\n');
  write('a.txt', 'a1\na2\na3\n');
  write('b.txt', 'b1\nb2\n');
  if (opts.commit !== false) {
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'init']);
    // Something in the stash too, to check it is left alone.
    write('a.txt', 'stashed\n');
    git(['stash', '-q']);
  }
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bhome-')));
  repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-repo-')));
  gitConfig = path.join(home, 'gitconfig');
  fs.writeFileSync(gitConfig, '');
  guard = undefined;
});

afterEach(() => {
  try {
    checkRepo('(after the test)');
    // Every snapshot folder is gone once its post hook ran.
    const bashDir = path.join(home, 'store', 'bash');
    if (fs.existsSync(bashDir)) expect(fs.readdirSync(bashDir)).toEqual([]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

describe('hook.js Bash capture', () => {
  it('modifying a tracked, committed file: baseline holds the committed content', () => {
    makeRepo();
    guardRepo();
    bash(() => write('a.txt', 'a1\nA2\na3\n'));
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a1\na2\na3\n', sessionId: 's1', path: realPath(f('a.txt')) });
    const posts = postsFor('a.txt');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ tool: 'Bash', contentHash: sha256('a1\nA2\na3\n'), contentHashNormalized: sha256('a1\nA2\na3\n') });
    // Nothing else was touched, so nothing else is reported.
    expect(baseline('b.txt')).toBeUndefined();
    const kinds = events().map((e) => (e.kind === 'file' ? e.phase : e.kind));
    expect(kinds).toEqual(['bash-pre', 'post', 'bash-post']);
    expect(git(['status', '--porcelain=v1'])).toBe(' M a.txt\n');
  });

  it('a tracked file with unstaged changes: baseline holds those changes', () => {
    makeRepo();
    write('a.txt', 'unstaged\n');
    guardRepo();
    bash(() => write('a.txt', 'claude\n'));
    expect(baseline('a.txt')!.content).toBe('unstaged\n');
  });

  it('a file with staged changes and different unstaged changes: baseline holds the on-disk version', () => {
    makeRepo();
    write('a.txt', 'staged\n');
    git(['add', 'a.txt']);
    write('a.txt', 'on disk\n');
    guardRepo();
    bash(() => write('a.txt', 'claude\n'));
    expect(baseline('a.txt')!.content).toBe('on disk\n');
    // The staging area still holds the staged version.
    expect(git(['show', ':a.txt'])).toBe('staged\n');
  });

  it('an untracked file that is not ignored: baseline holds its old content', () => {
    makeRepo();
    write('u.txt', 'untracked\n');
    guardRepo();
    bash(() => write('u.txt', 'changed\n'));
    expect(baseline('u.txt')).toMatchObject({ existed: true, content: 'untracked\n' });
  });

  it('a new file: baseline has existed: false', () => {
    makeRepo();
    guardRepo();
    bash(() => write('dir/new.txt', 'hello\n'));
    expect(baseline('dir/new.txt')).toMatchObject({ existed: false, content: null });
    expect(postsFor('dir/new.txt')[0].contentHash).toBe(sha256('hello\n'));
  });

  it('deleting a tracked and an untracked file: baselines with their content, post events with null hashes', () => {
    makeRepo();
    write('u.txt', 'untracked\n');
    guardRepo();
    bash(() => {
      fs.unlinkSync(f('a.txt'));
      fs.unlinkSync(f('u.txt'));
    });
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a1\na2\na3\n' });
    expect(baseline('u.txt')).toMatchObject({ existed: true, content: 'untracked\n' });
    for (const name of ['a.txt', 'u.txt']) {
      expect(postsFor(name)).toHaveLength(1);
      expect(postsFor(name)[0]).toMatchObject({ contentHash: null, contentHashNormalized: null });
    }
  });

  it('mv a.txt c.txt: a.txt deleted, c.txt added', () => {
    makeRepo();
    guardRepo();
    bash(() => fs.renameSync(f('a.txt'), f('c.txt')));
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a1\na2\na3\n' });
    expect(baseline('c.txt')).toMatchObject({ existed: false });
  });

  it('changing an ignored file captures nothing', () => {
    makeRepo();
    write('ignored/x.txt', 'one\n');
    write('build.log', 'one\n');
    guardRepo();
    bash(() => {
      write('ignored/x.txt', 'two\n');
      write('build.log', 'two\n');
      write('ignored/new.txt', 'new\n');
    });
    expect(store().readAllBaselines().size).toBe(0);
    expect(events().map((e) => e.kind)).toEqual(['bash-pre', 'bash-post']);
  });

  it('a file that already has a baseline: baseline unchanged, post event written', () => {
    makeRepo();
    guardRepo();
    bash(() => write('a.txt', 'first\n'));
    bash(() => write('a.txt', 'second\n'));
    expect(baseline('a.txt')!.content).toBe('a1\na2\na3\n');
    expect(postsFor('a.txt').map((e) => e.contentHash)).toEqual([sha256('first\n'), sha256('second\n')]);
  });

  it('more than maxFiles changes: no new baselines, one bash-too-many event, posts for files already under review', () => {
    makeRepo();
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ bash: { enabled: true, maxFiles: 2 } }));
    guardRepo();
    bash(() => write('a.txt', 'reviewed\n'));
    expect(baseline('a.txt')).toBeDefined();
    bash(
      () => {
        write('a.txt', 'again\n');
        write('b.txt', 'b changed\n');
        write('n1.txt', 'x');
      },
      { command: 'sed -i s/x/y/ *' },
    );
    expect(baseline('a.txt')!.content).toBe('a1\na2\na3\n');
    expect(baseline('b.txt')).toBeUndefined();
    expect(baseline('n1.txt')).toBeUndefined();
    const tooMany = events().filter((e) => e.kind === 'bash-too-many');
    expect(tooMany).toHaveLength(1);
    expect(tooMany[0]).toMatchObject({ count: 3, command: 'sed -i s/x/y/ *', repoRoot: repo });
    expect(postsFor('a.txt')).toHaveLength(2);
    expect(postsFor('b.txt')).toHaveLength(0);
    // The window still closes after the post events.
    const kinds = events().map((e) => (e.kind === 'file' ? e.phase : e.kind));
    expect(kinds.slice(-3)).toEqual(['bash-too-many', 'post', 'bash-post']);
  });

  it('with no config.json the defaults apply (100 files)', () => {
    makeRepo();
    guardRepo();
    bash(() => {
      for (let i = 0; i < 100; i++) write(`many/${i}.txt`, `${i}\n`);
    });
    expect(store().readAllBaselines().size).toBe(100);
    bash(() => {
      for (let i = 0; i < 101; i++) write(`more/${i}.txt`, `${i}\n`);
    });
    expect(store().readAllBaselines().size).toBe(100);
    expect(events().filter((e) => e.kind === 'bash-too-many')).toHaveLength(1);
  });

  it('a same-size change in the same second as the last write to the user\'s index is captured', () => {
    makeRepo();
    for (let i = 0; i < 5; i++) {
      write('f.txt', 'aaaa\n');
      git(['add', 'f.txt']);
      guardRepo();
      const id = `toolu_race${i}`;
      runHook('pre', bashInput(id));
      write('f.txt', 'bbbb\n');
      runHook('post', bashInput(id));
      expect(baseline('f.txt'), `round ${i}`).toMatchObject({ content: 'aaaa\n' });
      expect(postsFor('f.txt').at(-1)).toMatchObject({ contentHash: sha256('bbbb\n') });
      checkRepo(`round ${i}`);
      fs.rmSync(path.join(home, 'store'), { recursive: true, force: true });
    }
  });

  it('a same-size change made in the second the user\'s index was written, before the pre hook, is in the baseline', () => {
    // Git trusts an index entry whose size and time match the file, unless
    // the entry is not older than the index file itself. The copy of the
    // index must keep the original's time, or Git trusts this entry.
    makeRepo();
    const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    for (let i = 0; i < 3; i++) {
      // Start just after a second boundary, so the next three steps share one second.
      sleep(1000 - (Date.now() % 1000) + 5);
      write('f.txt', 'aaaa\n');
      git(['add', 'f.txt']);
      write('f.txt', 'bbbb\n');
      sleep(1100);
      guardRepo();
      const id = `toolu_racy${i}`;
      runHook('pre', bashInput(id));
      write('f.txt', 'cc\n');
      runHook('post', bashInput(id));
      expect(baseline('f.txt'), `round ${i}`).toMatchObject({ content: 'bbbb\n' });
      checkRepo(`round ${i}`);
      fs.rmSync(path.join(home, 'store'), { recursive: true, force: true });
    }
  }, 20000);

  it('a folder that is not a Git repository: exits 0 and writes only a log line', () => {
    write('a.txt', 'x\n');
    bash(() => write('a.txt', 'y\n'));
    expect(fs.existsSync(path.join(home, 'store'))).toBe(false);
    expect(hookLog()).toMatch(/is not in a Git work tree; not captured/);
  });

  it('a repository with no commits', () => {
    makeRepo({ commit: false });
    expect(fs.existsSync(path.join(repo, '.git', 'index'))).toBe(false);
    guardRepo();
    bash(() => {
      write('a.txt', 'changed\n');
      write('new.txt', 'new\n');
    });
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a1\na2\na3\n' });
    expect(baseline('new.txt')).toMatchObject({ existed: false });
    expect(hookLog()).toMatch(/no index to start from/);
  });

  it('core.autocrlf=true with a CRLF file: changing one line gives a one-line hunk', () => {
    makeRepo();
    git(['config', 'core.autocrlf', 'true']);
    write('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    git(['add', 'crlf.txt']);
    git(['commit', '-q', '-m', 'crlf']);
    guardRepo();
    bash(() => write('crlf.txt', 'one\r\nTWO\r\nthree\r\n'));
    const rec = baseline('crlf.txt')!;
    expect(rec.content).toBe('one\r\ntwo\r\nthree\r\n');
    const model = new ReviewFile({ path: f('crlf.txt'), existed: true, baseline: rec.content, current: 'one\r\nTWO\r\nthree\r\n' });
    expect(model.exactHunks()).toHaveLength(1);
    expect(model.exactHunks()[0].removed).toEqual(['two\r\n']);
  });

  it('core.autocrlf=true with a file that is LF on disk: the baseline is LF', () => {
    makeRepo();
    git(['config', 'core.autocrlf', 'true']);
    write('lf.txt', 'one\ntwo\nthree\n');
    git(['add', 'lf.txt']);
    git(['commit', '-q', '-m', 'lf']);
    guardRepo();
    bash(() => write('lf.txt', 'one\nTWO\nthree\n'));
    const rec = baseline('lf.txt')!;
    expect(rec.content).toBe('one\ntwo\nthree\n');
    const model = new ReviewFile({ path: f('lf.txt'), existed: true, baseline: rec.content, current: 'one\nTWO\nthree\n' });
    expect(model.exactHunks()).toHaveLength(1);
  });

  it('a path with a filter attribute is skipped and logged', () => {
    makeRepo();
    write('.gitattributes', '*.bin filter=lfs diff=lfs merge=lfs -text\nplain.txt -filter\n');
    // A filter driver that does nothing, so the test needs no Git LFS.
    git(['config', 'filter.lfs.clean', 'cat']);
    git(['config', 'filter.lfs.smudge', 'cat']);
    write('model.bin', 'v1\n');
    write('plain.txt', 'p1\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'attrs']);
    guardRepo();
    bash(() => {
      write('model.bin', 'v2\n');
      write('plain.txt', 'p2\n');
    });
    expect(baseline('model.bin')).toBeUndefined();
    expect(postsFor('model.bin')).toHaveLength(0);
    expect(baseline('plain.txt')).toMatchObject({ content: 'p1\n' });
    expect(hookLog()).toMatch(/skip model\.bin: has a Git filter attribute/);
  });

  it('a symlink changed by the command is skipped', () => {
    makeRepo();
    fs.symlinkSync('a.txt', f('link'));
    git(['add', 'link']);
    git(['commit', '-q', '-m', 'link']);
    guardRepo();
    bash(() => {
      fs.unlinkSync(f('link'));
      fs.symlinkSync('b.txt', f('link'));
      fs.symlinkSync('b.txt', f('link2'));
    });
    expect(store().readAllBaselines().size).toBe(0);
    expect(hookLog()).toMatch(/skip link: symlink or submodule/);
  });

  it('a post hook from PostToolUseFailure is handled like PostToolUse', () => {
    makeRepo();
    guardRepo();
    bash(() => write('a.txt', 'failed later\n'), { event: 'PostToolUseFailure' });
    expect(baseline('a.txt')!.content).toBe('a1\na2\na3\n');
    expect(postsFor('a.txt')).toHaveLength(1);
  });

  it('PowerShell is captured the same way', () => {
    makeRepo();
    guardRepo();
    const input = { ...bashInput('toolu_ps'), tool_name: 'PowerShell' };
    runHook('pre', input);
    write('a.txt', 'ps\n');
    runHook('post', input);
    expect(baseline('a.txt')!.content).toBe('a1\na2\na3\n');
    expect(postsFor('a.txt')[0]).toMatchObject({ tool: 'PowerShell' });
  });

  it('run_in_background: pre and post write nothing', () => {
    makeRepo();
    guardRepo();
    const input = bashInput('toolu_bg', 'sleep 1 && touch x', { run_in_background: true });
    runHook('pre', input);
    write('a.txt', 'bg\n');
    runHook('post', { ...input, tool_response: { backgroundTaskId: 'b1' } });
    expect(fs.existsSync(path.join(home, 'store'))).toBe(false);
    expect(hookLog()).toMatch(/run_in_background; not captured/);
  });

  it('a command that timed out and went to the background: changes so far are captured, and it is logged', () => {
    makeRepo();
    guardRepo();
    const input = bashInput('toolu_to', 'sleep 999');
    runHook('pre', input);
    write('a.txt', 'before timeout\n');
    runHook('post', { ...input, tool_response: { backgroundTaskId: 'b2' } });
    expect(baseline('a.txt')!.content).toBe('a1\na2\na3\n');
    expect(hookLog()).toMatch(/still running in the background; later changes are not captured/);
  });

  it('two interleaved calls: each file gets one baseline, from before both calls', () => {
    makeRepo();
    guardRepo();
    const a = bashInput('toolu_A');
    const b = bashInput('toolu_B');
    runHook('pre', a);
    runHook('pre', b);
    write('a.txt', 'changed\n');
    write('new.txt', 'new\n');
    runHook('post', b);
    runHook('post', a);
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a1\na2\na3\n' });
    expect(baseline('new.txt')).toMatchObject({ existed: false });
    expect(store().readAllBaselines().size).toBe(2);
    expect(postsFor('a.txt')).toHaveLength(2);
    expect(events().filter((e) => e.kind === 'bash-post')).toHaveLength(2);
  });

  it('a post hook with no matching pre exits 0 and writes nothing', () => {
    makeRepo();
    guardRepo();
    runHook('post', bashInput('toolu_none'));
    expect(fs.existsSync(path.join(home, 'store'))).toBe(false);
  });

  it('a store/bash folder older than 24 hours is deleted on the next Bash call', () => {
    makeRepo();
    guardRepo();
    const stale = path.join(home, 'store', 'bash', 'toolu_old');
    const fresh = path.join(home, 'store', 'bash', 'toolu_recent');
    for (const d of [stale, fresh]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'state.json'), '{}');
    }
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    bash(() => write('a.txt', 'x\n'));
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    fs.rmSync(fresh, { recursive: true });
  });

  it('config.json with enabled: false: Bash calls write nothing, Edit and Write still work', () => {
    makeRepo();
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ bash: { enabled: false, maxFiles: 100 } }));
    guardRepo();
    bash(() => write('a.txt', 'x\n'));
    expect(fs.readdirSync(home).sort()).toEqual(['config.json', 'gitconfig']);
    const edit = { session_id: 's1', cwd: repo, tool_name: 'Edit', tool_input: { file_path: f('b.txt') } };
    runHook('pre', edit);
    write('b.txt', 'edited\n');
    runHook('post', edit);
    expect(baseline('b.txt')!.content).toBe('b1\nb2\n');
  });

  it('an unreadable config.json means the defaults', () => {
    makeRepo();
    fs.writeFileSync(path.join(home, 'config.json'), '{ not json');
    guardRepo();
    bash(() => write('a.txt', 'x\n'));
    expect(baseline('a.txt')).toBeDefined();
  });

  it('binary and large files are skipped, before and after', () => {
    makeRepo();
    write('bin.dat', Buffer.from([1, 0, 2]));
    git(['add', 'bin.dat']);
    git(['commit', '-q', '-m', 'bin']);
    guardRepo();
    bash(() => {
      write('bin.dat', 'now text\n');
      write('big.txt', 'x'.repeat(2 * 1024 * 1024 + 1));
    });
    expect(store().readAllBaselines().size).toBe(0);
    expect(hookLog()).toMatch(/skip bin\.dat: before the command it was binary/);
    expect(hookLog()).toMatch(/skip big\.txt: larger than 2 MB/);
  });

  it('a file the command stops ignoring is not taken for a new file (Undo would delete it)', () => {
    makeRepo();
    write('ignored/secret.env', 'TOKEN=1\n');
    guardRepo();
    const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    sleep(20);
    bash(() => {
      write('.gitignore', '*.log\n');
      write('ignored/created.txt', 'new\n');
    });
    expect(baseline('ignored/secret.env')).toBeUndefined();
    expect(postsFor('ignored/secret.env')).toHaveLength(0);
    expect(hookLog()).toMatch(/skip ignored\/secret\.env: it existed before the command/);
    // Files the command did create there, and the .gitignore change, are captured.
    expect(baseline('ignored/created.txt')).toMatchObject({ existed: false });
    expect(baseline('.gitignore')).toMatchObject({ content: 'ignored/\n*.log\n' });
  });

  it('a file Git cannot read, or a nested repository with no commit, does not stop the capture', () => {
    makeRepo();
    write('locked.txt', 'secret\n');
    fs.chmodSync(f('locked.txt'), 0o000);
    fs.mkdirSync(f('nested'));
    git(['init', '-q'], f('nested'));
    guardRepo();
    try {
      bash(() => write('a.txt', 'still captured\n'));
      expect(baseline('a.txt')).toMatchObject({ content: 'a1\na2\na3\n' });
      if (process.getuid?.() !== 0) expect(hookLog()).toMatch(/some files could not be read/);
    } finally {
      fs.chmodSync(f('locked.txt'), 0o644);
    }
  });

  it('a deleted file whose folder is now a symlink to somewhere else is skipped', () => {
    makeRepo();
    write('config/app.json', '{"old":true}\n');
    write('shared/config/app.json', '{"shared":true}\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'config']);
    guardRepo();
    bash(() => {
      fs.rmSync(f('config'), { recursive: true });
      fs.symlinkSync('shared/config', f('config'));
    });
    expect(baseline('shared/config/app.json')).toBeUndefined();
    expect(store().readAllBaselines().size).toBe(0);
    expect(hookLog()).toMatch(/skip config\/app\.json: a folder on its path is now a symlink/);
  });

  it('runs no Git hooks of the user\'s, such as post-index-change', () => {
    makeRepo();
    const marker = path.join(home, 'hook-ran');
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    git(['add', 'a.txt']); // the hook works: Git runs it here
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);
    guardRepo();
    bash(() => write('a.txt', 'x\n'));
    expect(baseline('a.txt')).toBeDefined();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('leaves out the review store when it is inside the repository', () => {
    makeRepo();
    const outer = home;
    home = path.join(repo, 'review-home');
    fs.mkdirSync(home);
    try {
      guardRepo();
      bash(() => write('a.txt', 'x\n'));
      bash(() => write('b.txt', 'y\n'));
      const paths = [...store().readAllBaselines().values()].map((r) => path.relative(repo, r.path)).sort();
      expect(paths).toEqual(['a.txt', 'b.txt']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      home = outer;
    }
  });

  it('runs from a subfolder, a path with spaces, and a worktree', () => {
    makeRepo();
    write('sub dir/deep/x.txt', 'x1\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'sub']);
    guardRepo();
    const id = 'toolu_sub';
    const input = { ...bashInput(id), cwd: f('sub dir/deep') };
    runHook('pre', input);
    write('sub dir/deep/x.txt', 'x2\n');
    write('a.txt', 'root too\n');
    runHook('post', input);
    expect(baseline('sub dir/deep/x.txt')!.content).toBe('x1\n');
    expect(baseline('a.txt')!.content).toBe('a1\na2\na3\n');
    const kinds = events().filter((e) => e.kind === 'bash-pre');
    expect(kinds[0]).toMatchObject({ repoRoot: repo });
    checkRepo('(subfolder)');

    // A linked worktree keeps its index under the main repository's .git.
    const wt = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-wt-'))) + '/w';
    try {
      git(['worktree', 'add', '-q', wt]);
      guardRepo();
      const winput = { ...bashInput('toolu_wt'), cwd: wt };
      runHook('pre', winput);
      fs.writeFileSync(path.join(wt, 'b.txt'), 'in worktree\n');
      runHook('post', winput);
      expect(store().readBaseline(keyForPath(path.join(wt, 'b.txt')))).toMatchObject({ content: 'b1\nb2\n' });
      checkRepo('(worktree)');
    } finally {
      guard = undefined;
      git(['worktree', 'remove', '--force', wt]);
      fs.rmSync(path.dirname(wt), { recursive: true, force: true });
    }
  });
});
