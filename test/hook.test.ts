import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditEvent, keyForPath, normalizedHash, realPath, sha256, Store } from '../src/store/store';

const HOOK = path.resolve(__dirname, '../hook/hook.js');

let home: string;
let work: string;

/** A file event (these tests make no Bash events). */
const fileEvent = (store: Store, name: string) => store.readEvent(name) as EditEvent;

function runHook(phase: string, input: unknown) {
  const res = spawnSync(process.execPath, [HOOK, phase], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: { ...process.env, CLAUDE_REVIEW_HOME: home },
    encoding: 'utf8',
  });
  return res;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-home-'));
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-work-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

describe('hook.js', () => {
  it('snapshots the first edit only and records pre and post events', () => {
    const file = path.join(work, 'a.txt');
    fs.writeFileSync(file, 'one\n');
    const input = { session_id: 's1', cwd: work, tool_name: 'Edit', tool_input: { file_path: file } };

    const pre = runHook('pre', input);
    expect(pre.status).toBe(0);
    expect(pre.stdout).toBe('');
    fs.writeFileSync(file, 'two\n');
    expect(runHook('post', input).status).toBe(0);

    // Second edit: baseline must keep the original content.
    runHook('pre', input);
    fs.writeFileSync(file, 'three\n');
    runHook('post', input);

    const store = new Store(home);
    const key = keyForPath(realPath(file));
    const rec = store.readBaseline(key);
    expect(rec).toMatchObject({ existed: true, content: 'one\n', sessionId: 's1', path: realPath(file) });

    const names = store.listEventNames();
    expect(names.map((n) => fileEvent(store, n).phase)).toEqual(['pre', 'post', 'pre', 'post']);
    const lastPost = fileEvent(store, names[3]);
    expect(lastPost.contentHash).toBe(sha256('three\n'));
    expect(lastPost.path).toBe(realPath(file));
  });

  it('handles MultiEdit like Edit', () => {
    const file = path.join(work, 'm.txt');
    fs.writeFileSync(file, 'one\n');
    const input = { session_id: 's1', cwd: work, tool_name: 'MultiEdit', tool_input: { file_path: file } };
    runHook('pre', input);
    fs.writeFileSync(file, 'two\n');
    runHook('post', input);
    const store = new Store(home);
    expect(store.readBaseline(keyForPath(realPath(file)))).toMatchObject({ existed: true, content: 'one\n' });
    expect(store.listEventNames().map((n) => fileEvent(store, n))).toMatchObject([
      { phase: 'pre', tool: 'MultiEdit' },
      { phase: 'post', tool: 'MultiEdit', contentHash: sha256('two\n') },
    ]);
  });

  it('records a new file as existed: false and resolves relative paths against cwd', () => {
    const input = { session_id: 's1', cwd: work, tool_name: 'Write', tool_input: { file_path: 'sub/new.ts' } };
    runHook('pre', input);
    const abs = path.join(work, 'sub', 'new.ts');
    fs.mkdirSync(path.dirname(abs));
    fs.writeFileSync(abs, 'hi');
    runHook('post', input);
    const store = new Store(home);
    const rec = store.readBaseline(keyForPath(realPath(abs)));
    expect(rec).toMatchObject({ existed: false, content: null });
  });

  it('skips binary and large files and logs them', () => {
    const bin = path.join(work, 'b.bin');
    fs.writeFileSync(bin, Buffer.from([1, 2, 0, 3]));
    const big = path.join(work, 'big.txt');
    fs.writeFileSync(big, 'x'.repeat(2 * 1024 * 1024 + 1));
    for (const f of [bin, big]) runHook('pre', { cwd: work, tool_input: { file_path: f } });
    const store = new Store(home);
    expect(store.readAllBaselines().size).toBe(0);
    expect(store.listEventNames()).toEqual([]);
    expect(fs.readFileSync(path.join(home, 'hook.log'), 'utf8')).toMatch(/binary[\s\S]*larger than 2 MB/);
  });

  it('drops a UTF-8 BOM so hashes match the VS Code document text', () => {
    const file = path.join(work, 'bom.txt');
    fs.writeFileSync(file, '﻿hello\n');
    runHook('pre', { cwd: work, tool_input: { file_path: file } });
    runHook('post', { cwd: work, tool_input: { file_path: file } });
    const store = new Store(home);
    expect(store.readBaseline(keyForPath(realPath(file)))!.content).toBe('hello\n');
    const post = fileEvent(store, store.listEventNames()[1]);
    expect(post.contentHash).toBe(sha256('hello\n'));
  });

  it('also hashes the content with line endings normalised, matching the extension', () => {
    const file = path.join(work, 'mixed.txt');
    fs.writeFileSync(file, 'a\r\nb\nc\rd');
    runHook('pre', { cwd: work, tool_input: { file_path: file } });
    runHook('post', { cwd: work, tool_input: { file_path: file } });
    const store = new Store(home);
    const post = fileEvent(store, store.listEventNames()[1]);
    expect(post.contentHash).toBe(sha256('a\r\nb\nc\rd'));
    expect(post.contentHashNormalized).toBe(sha256('a\nb\nc\nd'));
    expect(post.contentHashNormalized).toBe(normalizedHash('a\r\nb\r\nc\r\nd'));
  });

  it('never fails: bad input, bad phase and unwritable store all exit 0 with no output', () => {
    for (const [phase, input] of [
      ['pre', 'not json'],
      ['bogus', '{}'],
      ['post', ''],
      ['pre', { tool_input: {} }],
    ] as const) {
      const res = runHook(phase, input);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
    }
    // Store path is a file, so mkdir fails.
    fs.writeFileSync(path.join(home, 'store'), 'blocker');
    const file = path.join(work, 'a.txt');
    fs.writeFileSync(file, 'x');
    const res = runHook('pre', { cwd: work, tool_input: { file_path: file } });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('');
    expect(fs.readFileSync(path.join(home, 'hook.log'), 'utf8')).toMatch(/error in pre/);
  });

  it('makes timestamps that always sort in time order', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { timestamp } = require(HOOK);
    const stamps: string[] = [];
    for (let i = 0; i < 2000; i++) stamps.push(timestamp());
    expect([...stamps].sort()).toEqual(stamps);
    expect(stamps[0]).toMatch(/^\d{13}\.\d{3}$/);
    expect(Math.abs(Store.eventTime(`${stamps[0]}-k-pre.json`) - Date.now())).toBeLessThan(1000);
  });

  it('runs fast', () => {
    const file = path.join(work, 'a.txt');
    fs.writeFileSync(file, 'x\n'.repeat(10000));
    const t = Date.now();
    runHook('pre', { cwd: work, tool_input: { file_path: file } });
    const ms = Date.now() - t;
    // Includes Node start-up; the script's own work is a few milliseconds.
    expect(ms).toBeLessThan(500);
    console.log(`hook pre took ${ms}ms including node start-up`);
  });
});

describe('hook.js review findings', () => {
  it('gives the same key at pre and post for a symlink whose target does not exist yet', () => {
    const target = path.join(work, 'target.txt');
    const link = path.join(work, 'link.txt');
    fs.symlinkSync(target, link);
    const input = { cwd: work, tool_name: 'Write', tool_input: { file_path: link } };
    runHook('pre', input);
    fs.writeFileSync(link, 'hello');
    runHook('post', input);
    const store = new Store(home);
    const names = store.listEventNames();
    const keys = names.map((n) => n.split('-')[1]);
    expect(keys[0]).toBe(keys[1]);
    expect(store.readBaseline(keyForPath(realPath(target)))).toMatchObject({ existed: false });
  });

  it('waits for data on a non-blocking stdin instead of skipping the snapshot', () => {
    const py = spawnSync('python3', ['--version']);
    if (py.status !== 0) return; // python3 is only used to make a non-blocking pipe
    const file = path.join(work, 'nb.txt');
    fs.writeFileSync(file, 'x\n');
    const input = JSON.stringify({ cwd: work, tool_input: { file_path: file } });
    const script = `
import os, fcntl, subprocess, sys, time
r, w = os.pipe()
fcntl.fcntl(r, fcntl.F_SETFL, fcntl.fcntl(r, fcntl.F_GETFL) | os.O_NONBLOCK)
p = subprocess.Popen([sys.argv[1], sys.argv[2], 'pre'], stdin=r)
os.close(r)
time.sleep(0.5)
os.write(w, sys.argv[3].encode())
os.close(w)
sys.exit(p.wait())
`;
    const res = spawnSync('python3', ['-c', script, process.execPath, HOOK, input], {
      env: { ...process.env, CLAUDE_REVIEW_HOME: home },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(new Store(home).readBaseline(keyForPath(realPath(file)))).toMatchObject({ content: 'x\n' });
  });
});
