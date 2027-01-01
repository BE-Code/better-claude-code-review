// install.sh end to end: a fake release (the bundle install.sh downloads,
// served from file:// URLs), a fake `code` command, and a temp home folder.
// Running it twice must leave identical files, and keep the user's settings.
import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'jsonc-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require('../scripts/lib.js');

const root = path.resolve(__dirname, '..');
const VERSION = '1.2.3';
let tmp: string;
let releases: string; // file:// download base: <releases>/v1.2.3/claude-review-1.2.3.tar.gz
let fakeBin: string;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-installsh-')));
  // The release bundle, built the way package.mjs and esbuild.mjs build it.
  const bundle = path.join(tmp, 'staging', `claude-review-${VERSION}`);
  fs.mkdirSync(bundle, { recursive: true });
  for (const name of ['install', 'uninstall']) {
    await esbuild.build({
      entryPoints: [path.join(root, 'scripts', `${name}.js`)],
      outfile: path.join(bundle, `${name}.js`),
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      mainFields: ['module', 'main'],
      logLevel: 'silent',
    });
  }
  fs.copyFileSync(path.join(root, 'hook', 'hook.js'), path.join(bundle, 'hook.js'));
  fs.writeFileSync(path.join(bundle, `claude-review-${VERSION}.vsix`), 'not really a vsix');
  fs.writeFileSync(path.join(bundle, 'README.md'), 'readme');
  releases = path.join(tmp, 'releases');
  fs.mkdirSync(path.join(releases, `v${VERSION}`), { recursive: true });
  const tar = spawnSync('tar', ['-czf', path.join(releases, `v${VERSION}`, `claude-review-${VERSION}.tar.gz`), '-C', path.dirname(bundle), path.basename(bundle)], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  expect(tar.status).toBe(0);
  fs.writeFileSync(path.join(tmp, 'latest.json'), JSON.stringify({ tag_name: `v${VERSION}`, draft: false, prerelease: false }));

  // `code` that "installs" by copying the .vsix into the home folder, so the snapshot covers it.
  fakeBin = path.join(tmp, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(
    path.join(fakeBin, 'code'),
    `#!/bin/sh
echo "$@" >> "$CLAUDE_REVIEW_INSTALL_HOME/code.log"
if [ "$1" = "--install-extension" ] && [ -n "\${FAKE_CODE_FAIL:-}" ]; then
  echo "Unable to install extension: it is not compatible with VS Code 1.0.0." >&2
  exit 1
fi
if [ "$1" = "--install-extension" ]; then
  rm -rf "$CLAUDE_REVIEW_INSTALL_HOME/.vscode/extensions/be-code.claude-review"
  mkdir -p "$CLAUDE_REVIEW_INSTALL_HOME/.vscode/extensions/be-code.claude-review"
  cp "$2" "$CLAUDE_REVIEW_INSTALL_HOME/.vscode/extensions/be-code.claude-review/"
fi
`,
    { mode: 0o755 },
  );
}, 60_000);

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function newHome(): string {
  return fs.mkdtempSync(path.join(tmp, 'home-'));
}

/** Run install.sh. `piped` feeds the script on standard input, like `curl ... | bash -s --`. */
function install(home: string, args: string[], opts: { piped?: boolean; env?: Record<string, string> } = {}) {
  const script = path.join(root, 'install.sh');
  const env = {
    // Only the fake `code`, Node and the system tools. Never the real `code`.
    PATH: [fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    HOME: home,
    TMPDIR: tmp,
    CLAUDE_REVIEW_INSTALL_HOME: home,
    CLAUDE_REVIEW_API_URL: `file://${path.join(tmp, 'latest.json')}`,
    CLAUDE_REVIEW_DOWNLOAD_URL: `file://${releases}`,
    ...opts.env,
  };
  const r = opts.piped
    ? spawnSync('bash', ['-s', '--', ...args], { input: fs.readFileSync(script), env, encoding: 'utf8', timeout: 60_000 })
    : spawnSync('bash', [script, ...args], { env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Every file under `dir` with a hash of its content (code.log, which grows every run, left out). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      if (e.isDirectory()) {
        out[`${rel}/`] = 'dir';
        walk(p);
      } else if (rel !== 'code.log') {
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
    }
  };
  walk(dir);
  return out;
}

function expectedHooks(home: string) {
  const hookFile = path.join(home, '.claude-review', 'bin', 'hook.js');
  const hooks: Record<string, unknown> = {};
  for (const [event, phase, matcher] of lib.HOOK_EVENTS) {
    hooks[event] = [{ matcher, hooks: [{ type: 'command', command: lib.hookCommand('node', hookFile, phase) }] }];
  }
  return hooks;
}

const readJson = (file: string) => parse(fs.readFileSync(file, 'utf8'));

describe('install.sh', () => {
  it('a clean install, then the same version again: identical files, and only the first needs a restart', () => {
    const home = newHome();
    const result = path.join(tmp, 'result-clean.json');
    const first = install(home, [`v${VERSION}`, '--yes'], { env: { CLAUDE_REVIEW_UPDATE_RESULT: result } });
    expect(first.status, first.out).toBe(0);
    expect(first.out).toMatch(/Start VS Code|Full restart needed/);
    expect(JSON.parse(fs.readFileSync(result, 'utf8'))).toEqual({ ok: true, version: VERSION, argvChanged: true, restartNeeded: true });
    const once = snapshot(home);
    expect(readJson(path.join(home, '.vscode', 'argv.json'))).toEqual({ 'enable-proposed-api': [lib.EXTENSION_ID] });
    expect(readJson(path.join(home, '.claude', 'settings.json'))).toEqual({ hooks: expectedHooks(home) });
    expect(fs.readdirSync(path.join(home, '.claude-review', 'bin')).sort()).toEqual(['hook.js', 'uninstall.js']);
    expect(fs.readdirSync(path.join(home, '.vscode', 'extensions', 'be-code.claude-review'))).toEqual([`claude-review-${VERSION}.vsix`]);

    fs.rmSync(result);
    const second = install(home, [`v${VERSION}`, '--yes'], { env: { CLAUDE_REVIEW_UPDATE_RESULT: result } });
    expect(second.status, second.out).toBe(0);
    expect(second.out).toContain('No full restart needed');
    expect(second.out).toContain('hooks already up to date');
    expect(JSON.parse(fs.readFileSync(result, 'utf8'))).toEqual({ ok: true, version: VERSION, argvChanged: false, restartNeeded: false });
    expect(snapshot(home)).toEqual(once);
    // The extension was installed both times.
    expect(fs.readFileSync(path.join(home, 'code.log'), 'utf8').match(/--install-extension .*--force/g)).toHaveLength(2);
  });

  it('over an earlier install with user settings: converges, keeps everything else, then stays put', () => {
    const home = newHome();
    const argvFile = path.join(home, '.vscode', 'argv.json');
    const settingsFile = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(argvFile), { recursive: true });
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const argv = `// VS Code's own comment
{
\t"enable-crash-reporter": true,
\t"enable-proposed-api": ["${lib.EXTENSION_ID}", "me.other", "${lib.EXTENSION_ID}"]
}
`;
    fs.writeFileSync(argvFile, argv);
    const oldHook = `/old/node \\"${path.join(home, '.claude-review', 'bin', 'hook.js')}\\"`;
    fs.writeFileSync(
      settingsFile,
      `{
  "model": "opus", // mine
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "guard" }] },
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "${oldHook} pre" }] },
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "${oldHook} pre" }] }
    ],
    "Stop": [{ "hooks": [{ "type": "command", "command": "${oldHook} stop" }] }]
  }
}
`,
    );
    const bin = path.join(home, '.claude-review', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'hook.js'), '// old hook');
    fs.writeFileSync(path.join(bin, 'helper-from-v1.js'), '// stale');
    // A pending review must survive.
    const baselines = path.join(home, '.claude-review', 'store', 'baselines');
    fs.mkdirSync(baselines, { recursive: true });
    fs.writeFileSync(path.join(baselines, 'abc.json'), '{}');

    const first = install(home, ['--yes']); // no version: the latest release, from the API
    expect(first.status, first.out).toBe(0);
    expect(first.out).toContain(`Installing Better Claude Code Review v${VERSION}`);
    expect(first.out).toContain('Removed from an earlier version: helper-from-v1.js');

    const argvText = fs.readFileSync(argvFile, 'utf8');
    expect(argvText).toContain("// VS Code's own comment");
    expect(parse(argvText)).toEqual({ 'enable-crash-reporter': true, 'enable-proposed-api': [lib.EXTENSION_ID, 'me.other'] });
    expect(fs.readFileSync(`${argvFile}.bak`, 'utf8')).toBe(argv);
    const settingsText = fs.readFileSync(settingsFile, 'utf8');
    expect(settingsText).toContain('// mine');
    const s = parse(settingsText);
    expect(s.model).toBe('opus');
    expect(s.hooks.Stop).toBeUndefined();
    const want = expectedHooks(home) as Record<string, unknown[]>;
    expect(s.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }, ...want.PreToolUse]);
    expect(s.hooks.PostToolUse).toEqual(want.PostToolUse);
    expect(s.hooks.PostToolUseFailure).toEqual(want.PostToolUseFailure);
    expect(fs.readdirSync(bin).sort()).toEqual(['hook.js', 'uninstall.js']);
    expect(fs.readFileSync(path.join(bin, 'hook.js'), 'utf8')).toBe(fs.readFileSync(path.join(root, 'hook', 'hook.js'), 'utf8'));
    expect(fs.existsSync(path.join(baselines, 'abc.json'))).toBe(true);

    const once = snapshot(home);
    const second = install(home, ['--yes']);
    expect(second.status, second.out).toBe(0);
    expect(snapshot(home)).toEqual(once);
  });

  it('works when piped into bash (curl ... | bash -s -- vX.Y.Z)', () => {
    const home = newHome();
    const r = install(home, [`v${VERSION}`, '--yes'], { piped: true });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Done.');
    expect(readJson(path.join(home, '.claude', 'settings.json'))).toEqual({ hooks: expectedHooks(home) });
  });

  it('fails clearly, with a non-zero exit and a failure result, and changes nothing', () => {
    const home = newHome();
    const result = path.join(tmp, 'result-fail.json');
    const missing = install(home, ['v9.9.9', '--yes'], { env: { CLAUDE_REVIEW_UPDATE_RESULT: result } });
    expect(missing.status).not.toBe(0);
    expect(missing.out).toContain('Could not download');
    expect(JSON.parse(fs.readFileSync(result, 'utf8')).ok).toBe(false);
    fs.rmSync(result);

    const noApi = install(home, [], { env: { CLAUDE_REVIEW_API_URL: `file://${path.join(tmp, 'nope.json')}`, CLAUDE_REVIEW_UPDATE_RESULT: result } });
    expect(noApi.status).not.toBe(0);
    expect(noApi.out).toContain('Could not reach');
    expect(JSON.parse(fs.readFileSync(result, 'utf8')).ok).toBe(false);

    fs.writeFileSync(path.join(tmp, 'bad.json'), '{"message":"API rate limit exceeded"}');
    const noTag = install(home, [], { env: { CLAUDE_REVIEW_API_URL: `file://${path.join(tmp, 'bad.json')}` } });
    expect(noTag.status).not.toBe(0);
    expect(noTag.out).toContain('no tag_name');

    // A tag from the API goes into a URL: anything but a version is refused.
    fs.writeFileSync(path.join(tmp, 'evil.json'), JSON.stringify({ tag_name: 'v1.2.3;touch x' }));
    const evil = install(home, [], { env: { CLAUDE_REVIEW_API_URL: `file://${path.join(tmp, 'evil.json')}` } });
    expect(evil.status).not.toBe(0);
    expect(evil.out).toContain('Not a release version');

    for (const bad of [['1.2'], ['latest'], ['v1.2.3', 'v1.2.4'], ['--force']]) {
      const r = install(home, bad);
      expect(r.status, bad.join(' ')).not.toBe(0);
    }
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('review finding: when VS Code refuses the extension, the earlier install is left as it was', () => {
    const home = newHome();
    const bin = path.join(home, '.claude-review', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'hook.js'), '// old hook');
    fs.writeFileSync(path.join(bin, 'uninstall.js'), '// old uninstaller');
    const before = snapshot(home);
    const result = path.join(tmp, 'result-refused.json');
    const r = install(home, [`v${VERSION}`, '--yes'], { env: { FAKE_CODE_FAIL: '1', CLAUDE_REVIEW_UPDATE_RESULT: result } });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('not compatible');
    expect(JSON.parse(fs.readFileSync(result, 'utf8')).ok).toBe(false);
    expect(snapshot(home)).toEqual(before);
  });

  it('review finding: in VS Code\'s own terminal it does not ask to quit VS Code', () => {
    const home = newHome();
    const r = install(home, [`v${VERSION}`], { env: { TERM_PROGRAM: 'vscode' } });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Running in a VS Code terminal: not waiting');
    expect(r.out).not.toContain('Quit it fully');
    expect(r.out).toContain('Full restart needed');
  });

  it('review finding: --help works when piped', () => {
    const r = install(newHome(), ['--help'], { piped: true });
    expect(r.status).toBe(0);
    expect(r.out).toContain('Usage: install.sh [vX.Y.Z]');
    expect(r.out).not.toContain('unbound');
  });

  it('install.js reports a failure through the result file too', () => {
    const home = newHome();
    // Claude settings that are not valid JSON: install.js refuses before writing anything.
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{ "hooks": ');
    const result = path.join(tmp, 'result-invalid.json');
    const r = install(home, [`v${VERSION}`, '--yes'], { env: { CLAUDE_REVIEW_UPDATE_RESULT: result } });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('is not valid JSON');
    expect(JSON.parse(fs.readFileSync(result, 'utf8'))).toMatchObject({ ok: false });
    expect(fs.readdirSync(home)).toEqual(['.claude']);
  });
});
