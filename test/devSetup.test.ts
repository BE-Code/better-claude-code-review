import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'jsonc-parser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require('../scripts/lib.js');

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts', 'dev-setup.mjs');
const hookFile = path.join(root, 'hook', 'hook.js');

let tmp: string;
let envFile: string;

function run(folder?: string) {
  if (folder !== undefined) fs.writeFileSync(envFile, `# test\nCLAUDE_REVIEW_TEST_FOLDER="${folder}"\n`);
  const r = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_REVIEW_DEV_ENV: envFile, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig') },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

function expectedHooks() {
  const hooks: Record<string, unknown> = {};
  for (const [event, phase, matcher] of lib.HOOK_EVENTS) {
    hooks[event] = [{ matcher, hooks: [{ type: 'command', command: lib.hookCommand(process.execPath, hookFile, phase) }] }];
  }
  return hooks;
}

const settingsOf = (folder: string) => path.join(folder, '.claude', 'settings.local.json');

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-devsetup-')));
  envFile = path.join(tmp, '.env');
  fs.writeFileSync(path.join(tmp, 'gitconfig'), '');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('F5 setup (scripts/dev-setup.mjs)', () => {
  it('stops when no test folder is configured', () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('no test folder is set');
    fs.writeFileSync(envFile, '# CLAUDE_REVIEW_TEST_FOLDER=/somewhere\n');
    expect(run().status).toBe(1);
  });

  it('creates the folder, runs git init, writes the hooks, and is a no-op the second time', () => {
    const folder = path.join(tmp, 'a', 'test project');
    const r = run(folder);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Created');
    expect(r.out).toContain('Ran git init');
    expect(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: folder, encoding: 'utf8' }).trim()).toBe(folder);
    expect(parse(fs.readFileSync(settingsOf(folder), 'utf8'))).toEqual({ hooks: expectedHooks() });

    const before = fs.readFileSync(settingsOf(folder), 'utf8');
    const again = run(folder);
    expect(again.status).toBe(0);
    expect(again.out).toContain('Hooks up to date');
    expect(again.out).not.toContain('git init');
    expect(fs.readFileSync(settingsOf(folder), 'utf8')).toBe(before);
  });

  it('replaces old hooks but keeps other settings and comments', () => {
    const folder = path.join(tmp, 'p');
    fs.mkdirSync(path.join(folder, '.claude'), { recursive: true });
    fs.writeFileSync(settingsOf(folder), `{
  // my permissions
  "permissions": { "allow": ["Bash(ls:*)"] },
  "hooks": {
    "PreToolUse": [{ "matcher": "Edit|MultiEdit|Write", "hooks": [{ "type": "command", "command": "node old/hook.js pre" }] }]
  }
}
`);
    const r = run(folder);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Wrote hooks');
    const text = fs.readFileSync(settingsOf(folder), 'utf8');
    expect(text).toContain('// my permissions');
    expect(parse(text)).toEqual({ permissions: { allow: ['Bash(ls:*)'] }, hooks: expectedHooks() });
  });

  it('does not nest a repository inside an existing one', () => {
    const outer = path.join(tmp, 'outer');
    fs.mkdirSync(path.join(outer, 'sub'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: outer, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig') } });
    const r = run(path.join(outer, 'sub'));
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('git init');
    expect(fs.existsSync(path.join(outer, 'sub', '.git'))).toBe(false);
  });

  it('refuses a folder inside this repository, or one that contains it, without creating anything', () => {
    const inside = path.join(root, '.cr-devsetup-should-not-exist');
    const r = run(inside);
    expect(r.status).toBe(1);
    expect(r.out).toContain('must be outside this repository');
    expect(fs.existsSync(inside)).toBe(false);
    expect(run(path.dirname(root)).status).toBe(1);
  });

  it('stops on a settings file that is not valid JSON and leaves it alone', () => {
    const folder = path.join(tmp, 'bad');
    fs.mkdirSync(path.join(folder, '.claude'), { recursive: true });
    fs.writeFileSync(settingsOf(folder), '{ "hooks": ');
    const r = run(folder);
    expect(r.status).toBe(1);
    expect(r.out).toContain('is not valid JSON');
    expect(fs.readFileSync(settingsOf(folder), 'utf8')).toBe('{ "hooks": ');
  });
});
