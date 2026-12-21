import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compareEventNames, reviewableText, Store } from '../src/store/store';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const hook = require('../hook/hook.js');

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-store-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('store events', () => {
  it('reads the Bash events, and file events as before', () => {
    const store = new Store(home);
    store.ensure();
    const write = (name: string, body: unknown) => fs.writeFileSync(path.join(store.eventsDir, name), JSON.stringify(body));
    write('1000000000001.000-toolu_1-bash-pre.json', { kind: 'bash-pre', repoRoot: '/r', toolUseId: 'toolu_1', sessionId: 's', ts: '1000000000001.000' });
    write('1000000000002.000-k-post.json', { path: '/r/a', phase: 'post', sessionId: 's', contentHash: 'h', contentHashNormalized: 'n', tool: 'Bash' });
    write('1000000000003.000-toolu_1-bash-too-many.json', { kind: 'bash-too-many', repoRoot: '/r', toolUseId: 'toolu_1', count: 340, command: 'sed' });
    write('1000000000004.000-toolu_1-bash-post.json', { kind: 'bash-post', repoRoot: '/r', toolUseId: 'toolu_1' });
    write('1000000000005.000-x-bash-pre.json', { kind: 'bash-pre', toolUseId: 'x' });
    const events = store.listEventNames().map((n) => store.readEvent(n));
    expect(events.map((e) => e?.kind)).toEqual(['bash-pre', 'file', 'bash-too-many', 'bash-post', undefined]);
    expect(events[0]).toMatchObject({ repoRoot: '/r', toolUseId: 'toolu_1', sessionId: 's' });
    expect(events[1]).toMatchObject({ path: '/r/a', phase: 'post', contentHashNormalized: 'n', ts: '1000000000002.000' });
    expect(events[2]).toMatchObject({ count: 340, command: 'sed' });
  });

  it('sorts by time; on a tie a Bash window opens first and closes last', () => {
    const ts = '1000000000000.000';
    const names = [`${ts}-id-bash-post.json`, `${ts}-k-post.json`, `${ts}-id-bash-too-many.json`, `${ts}-k-pre.json`, `${ts}-id-bash-pre.json`];
    expect([...names].sort(compareEventNames)).toEqual([
      `${ts}-id-bash-pre.json`,
      `${ts}-k-pre.json`,
      `${ts}-id-bash-too-many.json`,
      `${ts}-k-post.json`,
      `${ts}-id-bash-post.json`,
    ]);
    expect(['1000000000001.000-a-bash-pre.json', '1000000000000.999-b-bash-post.json'].sort(compareEventNames)[0]).toMatch(/b-bash-post/);
  });
});

describe('hook config', () => {
  it('is written only when it changes', () => {
    const store = new Store(home);
    expect(store.writeConfig({ bash: { enabled: true, maxFiles: 100 } })).toBe(true);
    const mtime = fs.statSync(store.configFile).mtimeMs;
    expect(store.writeConfig({ bash: { enabled: true, maxFiles: 100 } })).toBe(false);
    expect(fs.statSync(store.configFile).mtimeMs).toBe(mtime);
    expect(store.writeConfig({ bash: { enabled: false, maxFiles: 100 } })).toBe(true);
    expect(JSON.parse(fs.readFileSync(store.configFile, 'utf8'))).toEqual({ bash: { enabled: false, maxFiles: 100 } });
  });
});

describe('reviewable text', () => {
  it('the hook and the extension apply the same checks to bytes', () => {
    const cases: Buffer[] = [
      Buffer.from('plain\n'),
      Buffer.from('\ufeffwith bom\r\n'),
      Buffer.from([0x61, 0x00, 0x62]),
      Buffer.from([0xff, 0xfe, 0x41]),
      Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
      Buffer.alloc(0),
    ];
    for (const bytes of cases) {
      const ours = reviewableText(bytes);
      const theirs = hook.reviewableText(bytes);
      if (ours.kind === 'text') expect(theirs).toEqual({ content: ours.content });
      else expect(theirs.skip, String(bytes.subarray(0, 8))).toBeTruthy();
      expect(ours.kind === 'text').toBe(theirs.content !== undefined);
    }
    expect(reviewableText(Buffer.from('\ufeffx'))).toEqual({ kind: 'text', content: 'x' });
  });
});
