import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require('../scripts/lib.js');

const ARGV = `// This configuration file allows you to pass permanent command line arguments to VS Code.
{
\t// Use software rendering instead of hardware accelerated rendering.
\t// "disable-hardware-acceleration": true,

\t"enable-crash-reporter": true,
\t"crash-reporter-id": "abc"
}
`;

const SETTINGS = `{
  "model": "opus",
  // my own hooks
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo hi" }] }
    ]
  }
}
`;

const cmds = { pre: 'node "/h/.claude-review/bin/hook.js" pre', post: 'node "/h/.claude-review/bin/hook.js" post' };

describe('argv.json editing', () => {
  it('adds the extension, keeps comments, and is idempotent', () => {
    const a = lib.addProposedApi(ARGV);
    expect(a.changed).toBe(true);
    expect(a.text).toContain('// Use software rendering');
    expect(parse(a.text)['enable-proposed-api']).toEqual([lib.EXTENSION_ID]);
    expect(parse(a.text)['crash-reporter-id']).toBe('abc');
    const b = lib.addProposedApi(a.text);
    expect(b.changed).toBe(false);
    expect(b.text).toBe(a.text);
  });

  it('appends to an existing list without removing other entries', () => {
    const text = '{ "enable-proposed-api": ["other.ext"] }';
    const a = lib.addProposedApi(text);
    expect(parse(a.text)['enable-proposed-api']).toEqual(['other.ext', lib.EXTENSION_ID]);
    const r = lib.removeProposedApi(a.text);
    expect(parse(r.text)['enable-proposed-api']).toEqual(['other.ext']);
  });

  it('creates argv.json content from nothing and removes cleanly', () => {
    const a = lib.addProposedApi('');
    expect(parse(a.text)).toEqual({ 'enable-proposed-api': [lib.EXTENSION_ID] });
    const r = lib.removeProposedApi(lib.addProposedApi(ARGV).text);
    expect(r.changed).toBe(true);
    expect(parse(r.text)).not.toHaveProperty('enable-proposed-api');
    expect(parse(r.text)['crash-reporter-id']).toBe('abc');
    expect(r.text).toContain('// Use software rendering');
  });

  it('refuses to edit invalid JSON', () => {
    expect(() => lib.addProposedApi('{ "a": ')).toThrow(/not valid JSON/);
  });
});

describe('Claude settings editing', () => {
  it('merges hooks into existing ones and is idempotent', () => {
    const a = lib.addHooks(SETTINGS, cmds);
    expect(a.changed).toBe(true);
    expect(a.text).toContain('// my own hooks');
    const v = parse(a.text);
    expect(v.model).toBe('opus');
    expect(v.hooks.PreToolUse).toHaveLength(2);
    expect(v.hooks.PreToolUse[0].matcher).toBe('Bash');
    expect(v.hooks.PreToolUse[1]).toEqual({ matcher: 'Edit|MultiEdit|Write|Bash|PowerShell', hooks: [{ type: 'command', command: cmds.pre }] });
    expect(v.hooks.PostToolUse).toEqual([{ matcher: 'Edit|MultiEdit|Write|Bash|PowerShell', hooks: [{ type: 'command', command: cmds.post }] }]);
    // A failed shell command goes to PostToolUseFailure; the hook runs as "post".
    expect(v.hooks.PostToolUseFailure).toEqual([{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: cmds.post }] }]);
    const b = lib.addHooks(a.text, cmds);
    expect(b.changed).toBe(false);
    expect(b.text).toBe(a.text);
  });

  it('works on a missing settings file', () => {
    const a = lib.addHooks('', cmds);
    expect(Object.keys(parse(a.text).hooks)).toEqual(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
  });

  it('removes only our hooks', () => {
    const added = lib.addHooks(SETTINGS, cmds).text;
    const r = lib.removeHooks(added);
    expect(r.changed).toBe(true);
    const v = parse(r.text);
    expect(v.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }]);
    expect(v.hooks.PostToolUse).toBeUndefined();
    expect(v.hooks.PostToolUseFailure).toBeUndefined();
    expect(r.text).toContain('// my own hooks');
    // A group shared with someone else's hook keeps theirs.
    const shared = JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }, { type: 'command', command: cmds.post }] }] } });
    expect(parse(lib.removeHooks(shared).text).hooks.PostToolUse).toEqual([{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }] }]);
  });

  it('builds a quoted command with forward slashes', () => {
    expect(lib.hookCommand('node', path.join('/home/me', '.claude-review', 'bin', 'hook.js'), 'pre')).toBe('node "/home/me/.claude-review/bin/hook.js" pre');
    expect(lib.hookCommand('/opt/my node/bin/node', '/x/hook.js', 'post')).toBe('"/opt/my node/bin/node" "/x/hook.js" post');
  });
});

/** A folder with a fake `code` command that only records its arguments, so tests never touch the real VS Code. */
function fakeCodeBin(): { bin: string; log: string } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-fakebin-'));
  const log = path.join(bin, 'code.log');
  fs.writeFileSync(path.join(bin, 'code'), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
  return { bin, log };
}

describe('install.js --dry-run', () => {
  it('changes nothing and reports what it would do', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-inst-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-pkg-'));
    const fake = fakeCodeBin();
    fs.writeFileSync(path.join(dir, 'claude-review-0.1.0.vsix'), 'stub');
    fs.copyFileSync(path.resolve(__dirname, '../hook/hook.js'), path.join(dir, 'hook.js'));
    const res = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/install.js'), '--dry-run', '--vsix', path.join(dir, 'claude-review-0.1.0.vsix')], {
      env: { ...process.env, CLAUDE_REVIEW_INSTALL_HOME: home, PATH: `${fake.bin}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
    });
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Dry run: nothing was changed/);
    expect(res.stdout).toMatch(/enable-proposed-api/);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(fs.existsSync(fake.log)).toBe(false);
  });
});

describe('updates: re-running the installer converges', () => {
  it('argv.json: lists the extension exactly once, keeps other entries and comments', () => {
    const twice = `{
	// mine
	"enable-proposed-api": ["${lib.EXTENSION_ID}", "other.ext", /* why */ "${lib.EXTENSION_ID}"],
	"locale": "en"
}`;
    const a = lib.addProposedApi(twice);
    expect(a.changed).toBe(true);
    expect(parse(a.text)['enable-proposed-api']).toEqual([lib.EXTENSION_ID, 'other.ext']);
    expect(a.text).toContain('// mine');
    expect(parse(a.text).locale).toBe('en');
    expect(lib.addProposedApi(a.text).changed).toBe(false);

    // A single string (not a list) is kept as the first entry.
    const str = lib.addProposedApi('{ "enable-proposed-api": "other.ext" }');
    expect(parse(str.text)['enable-proposed-api']).toEqual(['other.ext', lib.EXTENSION_ID]);
    expect(parse(lib.addProposedApi('{ "enable-proposed-api": null }').text)['enable-proposed-api']).toEqual([lib.EXTENSION_ID]);
    expect(() => lib.addProposedApi('[]')).toThrow(/not a JSON object/);
  });

  it('settings: removes duplicates and entries an older version wrote on other events, once', () => {
    const old = 'node "/h/.claude-review/bin/hook.js"';
    const text = `{
  // keep me
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "guard" }] },
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "${old.replace(/"/g, '\\"')} pre" }] },
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "${old.replace(/"/g, '\\"')} pre" }] }
    ],
    "PostToolUse": [
      { "matcher": "Edit", "hooks": [{ "type": "command", "command": "fmt" }, { "type": "command", "command": "${old.replace(/"/g, '\\"')} post" }] }
    ],
    "Stop": [{ "hooks": [{ "type": "command", "command": "${old.replace(/"/g, '\\"')} stop" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "say hi" }] }]
  }
}
`;
    const a = lib.addHooks(text, cmds);
    expect(a.changed).toBe(true);
    const v = parse(a.text);
    expect(a.text).toContain('// keep me');
    expect(v.hooks.PreToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] },
      { matcher: lib.HOOK_MATCHER, hooks: [{ type: 'command', command: cmds.pre }] },
    ]);
    expect(v.hooks.PostToolUse).toEqual([
      { matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }] },
      { matcher: lib.HOOK_MATCHER, hooks: [{ type: 'command', command: cmds.post }] },
    ]);
    expect(v.hooks.PostToolUseFailure).toEqual([{ matcher: lib.FAILURE_MATCHER, hooks: [{ type: 'command', command: cmds.post }] }]);
    expect(v.hooks.Stop).toBeUndefined();
    expect(v.hooks.Notification).toEqual([{ hooks: [{ type: 'command', command: 'say hi' }] }]);
    expect(lib.ourHooksUpToDate(v, cmds)).toBe(true);
    const b = lib.addHooks(a.text, cmds);
    expect(b.changed).toBe(false);
    expect(b.text).toBe(a.text);
  });

  it('settings: a changed matcher is updated', () => {
    const a = lib.addHooks('', cmds).text;
    const edited = a.replace(`"matcher": "${lib.HOOK_MATCHER}"`, '"matcher": "Edit|Write"');
    expect(edited).not.toBe(a);
    const b = lib.addHooks(edited, cmds);
    expect(b.changed).toBe(true);
    expect(parse(b.text)).toEqual(parse(a));
  });

  it('replaceDirFiles: installs the new files and removes stale ones', () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-src-'));
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bin-')), 'bin');
    fs.writeFileSync(path.join(src, 'hook.js'), 'new hook');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'hook.js'), 'old hook');
    fs.writeFileSync(path.join(dir, 'helper-v1.js'), 'stale');
    fs.mkdirSync(path.join(dir, 'old-folder'));
    expect(lib.replaceDirFiles(dir, { 'hook.js': path.join(src, 'hook.js') }).sort()).toEqual(['helper-v1.js', 'old-folder']);
    expect(fs.readdirSync(dir)).toEqual(['hook.js']);
    expect(fs.readFileSync(path.join(dir, 'hook.js'), 'utf8')).toBe('new hook');
  });

  it('review finding: replacing our entry keeps comments next to the user\'s hooks', () => {
    const stale = (phase: string) => JSON.stringify(`/old/node "/h/.claude-review/bin/hook.js" ${phase}`);
    const text = `{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Edit", "hooks": [{ "type": "command", "command": ${stale('pre')} }] },
      // run prettier after edits
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "guard" }] }, // trailing note
      { "matcher": "Edit", "hooks": [{ "type": "command", "command": ${stale('pre')} }] }
    ],
    "PostToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "log" }] }, // after log
      { "matcher": "Edit", "hooks": [{ "type": "command", "command": ${stale('post')} }] },
    ]
  }
}
`;
    const a = lib.addHooks(text, cmds);
    for (const c of ['// run prettier after edits', '// trailing note', '// after log']) expect(a.text).toContain(c);
    const v = parse(a.text);
    expect(v.hooks.PreToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(['Bash', lib.HOOK_MATCHER]);
    expect(v.hooks.PostToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(['Bash', lib.HOOK_MATCHER]);
    const r = lib.removeHooks(a.text);
    for (const c of ['// run prettier after edits', '// trailing note', '// after log']) expect(r.text).toContain(c);
    expect(parse(r.text).hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }]);
  });

  it('review finding: settings shapes the editor cannot handle get a clear error, and nothing is written', () => {
    expect(() => lib.addHooks('{ "hooks": null }', cmds)).toThrow(/"hooks" in settings.json is not an object/);
    expect(() => lib.addHooks('{ "hooks": [] }', cmds)).toThrow(/"hooks" in settings.json is not an object/);
    expect(() => lib.addHooks('{ "hooks": {}, "hooks": { "Stop": [] } }', cmds)).toThrow(/"hooks" more than once/);
    expect(() => lib.addHooks('{ "hooks": { "PostToolUse": {} } }', cmds)).toThrow(/"hooks.PostToolUse" in settings.json is not a list/);
  });

  it('review finding: replaceDirFiles refuses a symlinked folder and leaves another run\'s temporary files', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bin-'));
    const src = path.join(base, 'hook.js');
    fs.writeFileSync(src, 'hook');
    const elsewhere = path.join(base, 'my-bin');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'precious'), 'keep');
    fs.symlinkSync(elsewhere, path.join(base, 'bin'));
    expect(() => lib.replaceDirFiles(path.join(base, 'bin'), { 'hook.js': src })).toThrow(/not a folder/);
    expect(fs.readdirSync(elsewhere)).toEqual(['precious']);

    const dir = path.join(base, 'real-bin');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.hook.js.4242.tmp'), 'another run');
    lib.replaceDirFiles(dir, { 'hook.js': src });
    expect(fs.readdirSync(dir).sort()).toEqual(['.hook.js.4242.tmp', 'hook.js']);
  });

  it('reads the version from the package name', () => {
    expect(lib.vsixVersion('/x/claude-review-1.2.0.vsix')).toBe('1.2.0');
    expect(lib.vsixVersion('claude-review-2.0.0-beta.1.vsix')).toBe('2.0.0-beta.1');
    expect(lib.vsixVersion('thing.vsix')).toBeUndefined();
  });
});

describe('review findings: JSON editing safety', () => {
  const ours = { pre: cmds.pre, post: cmds.post };

  it('uninstall keeps settings valid when our hooks are last before a trailing comma', () => {
    const text = `{
  "hooks": {
    "PreToolUse": [{ "matcher": "Edit|MultiEdit|Write", "hooks": [{ "type": "command", "command": ${JSON.stringify(cmds.pre)} }] }],
    "PostToolUse": [{ "matcher": "Edit|MultiEdit|Write", "hooks": [{ "type": "command", "command": ${JSON.stringify(cmds.post)} }] }],
    "PostToolUseFailure": [{ "matcher": "Bash|PowerShell", "hooks": [{ "type": "command", "command": ${JSON.stringify(cmds.post)} }] }],
  },
}
`;
    const r = lib.removeHooks(text);
    expect(r.changed).toBe(true);
    const errors: unknown[] = [];
    const v = parse(r.text, errors as never, { allowTrailingComma: true });
    expect(errors).toEqual([]);
    expect(v).toEqual({});
  });

  it('uninstall keeps comments inside the arrays it edits', () => {
    const argv = `{
\t"enable-proposed-api": [
\t\t// needed for X
\t\t"me.other-ext",
\t\t"${lib.EXTENSION_ID}"
\t]
}`;
    const a = lib.removeProposedApi(argv);
    expect(a.text).toContain('// needed for X');
    expect(parse(a.text)['enable-proposed-api']).toEqual(['me.other-ext']);

    const settings = `{
  "hooks": {
    "PreToolUse": [
      // guard rm -rf
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "guard", "timeout": 1.50 }] },
      { "matcher": "Edit|MultiEdit|Write", "hooks": [{ "type": "command", "command": ${JSON.stringify(cmds.pre)} }] }
    ]
  }
}`;
    const r = lib.removeHooks(settings);
    expect(r.text).toContain('// guard rm -rf');
    expect(r.text).toContain('"timeout": 1.50');
    expect(parse(r.text).hooks.PreToolUse).toHaveLength(1);
  });

  it('only treats our installed hook.js as ours', () => {
    const other = 'node ~/tools/claude-review-gate/hook.js';
    const text = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: other }] }] } });
    const a = lib.addHooks(text, ours);
    expect(parse(a.text).hooks.PreToolUse).toHaveLength(2);
    const r = lib.removeHooks(a.text);
    expect(parse(r.text).hooks.PreToolUse).toEqual([{ matcher: 'Edit', hooks: [{ type: 'command', command: other }] }]);
    expect(lib.isOurHookCommand('"C:\\Users\\me\\.claude-review\\bin\\hook.js" pre')).toBe(true);
  });

  it('install repairs a stale command for our hook', () => {
    const stale = lib.addHooks('', { pre: '/old/nvm/node "/h/.claude-review/bin/hook.js" pre', post: '/old/nvm/node "/h/.claude-review/bin/hook.js" post' }).text;
    const a = lib.addHooks(stale, ours);
    expect(a.changed).toBe(true);
    const v = parse(a.text);
    expect(v.hooks.PreToolUse).toHaveLength(1);
    expect(v.hooks.PreToolUse[0].hooks[0].command).toBe(cmds.pre);
    expect(v.hooks.PostToolUse[0].hooks[0].command).toBe(cmds.post);
    expect(v.hooks.PostToolUseFailure[0].hooks[0].command).toBe(cmds.post);
  });

  it('Bash capture: installs into settings with other hooks on all three events, twice, then uninstalls', () => {
    const mine = (cmd: string) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: cmd }] });
    const text = `{
  // keep me
  "hooks": {
    "PreToolUse": [${JSON.stringify(mine('guard'))}],
    "PostToolUse": [${JSON.stringify(mine('log-post'))}],
    "PostToolUseFailure": [
      // on failure
      ${JSON.stringify(mine('notify'))}
    ],
    "Stop": [{ "hooks": [{ "type": "command", "command": "done" }] }]
  }
}
`;
    const once = lib.addHooks(text, ours);
    expect(once.changed).toBe(true);
    const v = parse(once.text);
    expect(v.hooks.PreToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(['Bash', lib.HOOK_MATCHER]);
    expect(v.hooks.PostToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(['Bash', lib.HOOK_MATCHER]);
    expect(v.hooks.PostToolUseFailure).toEqual([mine('notify'), { matcher: lib.FAILURE_MATCHER, hooks: [{ type: 'command', command: cmds.post }] }]);
    const twice = lib.addHooks(once.text, ours);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
    const removed = lib.removeHooks(twice.text);
    expect(removed.changed).toBe(true);
    expect(parse(removed.text)).toEqual(parse(text));
    expect(removed.text).toContain('// keep me');
    expect(removed.text).toContain('// on failure');
  });

  it('accepts and keeps a UTF-8 byte order mark', () => {
    const a = lib.addProposedApi('\ufeff{ "x": 1 }');
    expect(a.text.startsWith('\ufeff')).toBe(true);
    expect(parse(a.text.slice(1))['enable-proposed-api']).toEqual([lib.EXTENSION_ID]);
    expect(lib.hasProposedApi(a.text)).toBe(true);
    expect(lib.removeProposedApi(a.text).text.startsWith('\ufeff')).toBe(true);
  });

  it('quotes Windows shell arguments with spaces', () => {
    expect(lib.quoteWinArg('C:\\Users\\Jane Doe\\x.vsix')).toBe('"C:\\Users\\Jane Doe\\x.vsix"');
    expect(lib.quoteWinArg('--force')).toBe('--force');
    expect(lib.quoteWinArg('a"b c')).toBe('"a""b c"');
  });

  it('install then uninstall round-trips across many layouts', () => {
    const layouts: string[] = [];
    const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] };
    for (const trailing of [false, true]) {
      for (const comment of [false, true]) {
        for (const shape of ['none', 'emptyHooks', 'emptyArrays', 'otherPre', 'otherBoth', 'otherFailure', 'extraKeyAfter']) {
          const c = (s: string) => (comment ? `// note\n${s}` : s);
          const t = trailing ? ',' : '';
          let hooks = '';
          if (shape === 'emptyHooks') hooks = `"hooks": {}${t}`;
          if (shape === 'emptyArrays') hooks = `"hooks": { "PreToolUse": []${t} "PostToolUse": []${t} }${t}`.replace(/\[\],(?= ")/, '[],').replace(/\[\] "/, '[], "');
          if (shape === 'otherPre') hooks = `"hooks": { ${c(`"PreToolUse": [${JSON.stringify(other)}${t}]`)}${t} }${t}`;
          if (shape === 'otherBoth') hooks = `"hooks": { "PreToolUse": [${JSON.stringify(other)}], ${c(`"PostToolUse": [${JSON.stringify(other)}${t}]`)}${t} }${t}`;
          if (shape === 'otherFailure') hooks = `"hooks": { ${c(`"PostToolUseFailure": [${JSON.stringify(other)}${t}]`)}${t} }${t}`;
          if (shape === 'extraKeyAfter') hooks = `"hooks": { "PreToolUse": [${JSON.stringify(other)}] }, "after": 1${t}`;
          layouts.push(`{\n  ${c('"model": "opus"')}${hooks ? ',\n  ' + hooks : t}\n}\n`);
        }
      }
    }
    let tested = 0;
    for (const text of layouts) {
      const errs: unknown[] = [];
      const before = parse(text, errs as never, { allowTrailingComma: true });
      if (errs.length) continue; // generator produced something invalid; not the code under test
      const added = lib.addHooks(text, ours).text;
      const removed = lib.removeHooks(added).text;
      const e2: unknown[] = [];
      const after = parse(removed, e2 as never, { allowTrailingComma: true });
      expect(e2, removed).toEqual([]);
      const strip = (v: { hooks?: Record<string, unknown[]> }) => {
        const copy = JSON.parse(JSON.stringify(v));
        if (copy.hooks) for (const k of Object.keys(copy.hooks)) if (Array.isArray(copy.hooks[k]) && copy.hooks[k].length === 0) delete copy.hooks[k];
        if (copy.hooks && Object.keys(copy.hooks).length === 0) delete copy.hooks;
        return copy;
      };
      expect(strip(after), `${text}\n---\n${removed}`).toEqual(strip(before));
      tested++;
    }
    expect(tested).toBeGreaterThanOrEqual(20);
  });
});
