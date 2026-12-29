import { describe, expect, it } from 'vitest';
import { compareVersions, parseSemVer } from '../src/update/semver';
import {
  CheckResult,
  KEYS,
  MIN_CHECK_INTERVAL_MS,
  RENOTIFY_MS,
  SNOOZE_MS,
  UpdateChecker,
  UpdateChoice,
  UpdateDeps,
  updateCommand,
} from '../src/update/updateChecker';

describe('semver', () => {
  it('parses releases, pre-releases and a leading v', () => {
    expect(parseSemVer('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, pre: [] });
    expect(parseSemVer('v10.0.1-beta.2+build.7')).toEqual({ major: 10, minor: 0, patch: 1, pre: ['beta', '2'] });
    for (const bad of ['1.2', '1.2.3.4', '01.2.3', 'v', '', 'latest', '1.2.3-', '1.2.x']) expect(parseSemVer(bad), bad).toBeUndefined();
  });

  it('orders by precedence, numerically, with releases above their pre-releases', () => {
    const sorted = ['0.9.9', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.2.0', '1.10.0', '2.0.0'];
    for (let i = 0; i < sorted.length; i++) {
      for (let j = 0; j < sorted.length; j++) {
        expect(Math.sign(compareVersions(sorted[i], sorted[j])), `${sorted[i]} vs ${sorted[j]}`).toBe(Math.sign(i - j));
      }
    }
    expect(compareVersions('v1.2.0', '1.2.0+meta')).toBe(0);
  });
});

/** A fake world: globalState shared by "windows", a clock, a GitHub answer, and recorded UI calls. */
function world(opts: { current?: string; latest?: string | Error } = {}) {
  const store = new Map<string, unknown>();
  const shared = {
    store,
    time: 1_800_000_000_000,
    latest: opts.latest ?? 'v1.1.0',
    fetches: 0,
  };
  const makeWindow = (current = opts.current ?? '1.0.0') => {
    const calls: string[] = [];
    let answer: UpdateChoice = undefined;
    const deps: UpdateDeps = {
      currentVersion: current,
      startedAt: shared.time,
      state: {
        get: <T>(k: string) => store.get(k) as T | undefined,
        update: async (k: string, v: unknown) => {
          if (v === undefined) store.delete(k);
          else store.set(k, v);
        },
      },
      now: () => shared.time,
      enabled: () => enabled.value,
      fetchLatestTag: async () => {
        shared.fetches++;
        if (shared.latest instanceof Error) throw shared.latest;
        return shared.latest;
      },
      ui: {
        offerUpdate: async (v) => {
          calls.push(`offer ${v}`);
          return answer;
        },
        upToDate: async (v) => void calls.push(`upToDate ${v}`),
        needsReload: async (v) => void calls.push(`needsReload ${v}`),
        checkFailed: async (r) => void calls.push(`failed ${r}`),
      },
      runUpdate: async (v) => void calls.push(`run ${v}`),
      log: { info: () => {}, warn: () => {} },
    };
    const enabled = { value: true };
    const checker = new UpdateChecker(deps);
    return {
      checker,
      calls,
      enabled,
      answer: (a: UpdateChoice) => (answer = a),
      auto: (): Promise<CheckResult> => checker.check(false),
      manual: (): Promise<CheckResult> => checker.check(true),
    };
  };
  const advance = (ms: number) => (shared.time += ms);
  return { shared, makeWindow, advance };
}

const HOUR = 60 * 60 * 1000;

describe('update checks', () => {
  it('offers a newer release once, and the next scheduled check within the hour skips the request', async () => {
    const w = world();
    const a = w.makeWindow();
    expect(await a.auto()).toEqual({ outcome: 'offered', latest: '1.1.0', choice: undefined });
    expect(a.calls).toEqual(['offer 1.1.0']);
    w.advance(MIN_CHECK_INTERVAL_MS - 1);
    expect((await a.auto()).outcome).toBe('recent');
    expect(w.shared.fetches).toBe(1);
  });

  it('coordinates windows through the shared state: one request, one notification', async () => {
    const w = world();
    const a = w.makeWindow();
    const b = w.makeWindow();
    await a.auto();
    expect((await b.auto()).outcome).toBe('recent');
    // An hour later window B checks, but A already showed this version.
    w.advance(HOUR);
    expect((await b.auto()).outcome).toBe('alreadyNotified');
    expect(b.calls).toEqual([]);
    expect(w.shared.fetches).toBe(2);
    // After a day it is offered again (the user dismissed it without choosing).
    w.advance(RENOTIFY_MS);
    expect((await b.auto()).outcome).toBe('offered');
  });

  it('a newer version than the one last shown is offered at once', async () => {
    const w = world();
    const a = w.makeWindow();
    await a.auto();
    w.advance(HOUR);
    w.shared.latest = 'v1.2.0';
    expect((await a.auto()).outcome).toBe('offered');
    expect(a.calls).toEqual(['offer 1.1.0', 'offer 1.2.0']);
  });

  it('Later snoozes every window for 24 hours', async () => {
    const w = world();
    const a = w.makeWindow();
    a.answer('later');
    await a.auto();
    expect(w.shared.store.get(KEYS.snoozeUntil)).toBe(w.shared.time + SNOOZE_MS);
    w.shared.latest = 'v1.2.0';
    const b = w.makeWindow();
    for (let h = 1; h < 24; h++) {
      w.advance(HOUR);
      expect((await b.auto()).outcome, `hour ${h}`).toBe('snoozed');
    }
    w.advance(HOUR);
    expect((await b.auto()).outcome).toBe('offered');
  });

  it('Skip this version stays quiet until a newer version comes out', async () => {
    const w = world();
    const a = w.makeWindow();
    a.answer('skip');
    await a.auto();
    expect(w.shared.store.get(KEYS.skippedVersion)).toBe('1.1.0');
    w.advance(3 * RENOTIFY_MS);
    expect((await a.auto()).outcome).toBe('skipped');
    w.advance(HOUR);
    w.shared.latest = 'v1.1.1';
    a.answer(undefined);
    expect((await a.auto()).outcome).toBe('offered');
  });

  it('Update now runs the update for that version', async () => {
    const w = world();
    const a = w.makeWindow();
    a.answer('update');
    expect((await a.auto()).choice).toBe('update');
    expect(a.calls).toEqual(['offer 1.1.0', 'run 1.1.0']);
  });

  it('says nothing when up to date, or when the setting is off', async () => {
    const w = world({ latest: 'v1.0.0' });
    const a = w.makeWindow();
    expect((await a.auto()).outcome).toBe('upToDate');
    w.shared.latest = 'v0.9.0';
    w.advance(HOUR);
    expect((await a.auto()).outcome).toBe('upToDate');
    a.enabled.value = false;
    w.shared.latest = 'v2.0.0';
    w.advance(HOUR);
    expect((await a.auto()).outcome).toBe('disabled');
    expect(a.calls).toEqual([]);
    expect(w.shared.fetches).toBe(2);
  });

  it('fails silently on scheduled checks and tries again on the next one', async () => {
    const w = world({ latest: new Error('GitHub answered HTTP 403') });
    const a = w.makeWindow();
    expect((await a.auto()).outcome).toBe('failed');
    expect(a.calls).toEqual([]);
    w.shared.latest = 'not-a-version';
    w.advance(HOUR);
    expect((await a.auto()).outcome).toBe('failed');
    expect(a.calls).toEqual([]);
    w.shared.latest = 'v1.1.0';
    w.advance(HOUR);
    expect((await a.auto()).outcome).toBe('offered');
  });

  it('the manual check ignores the last check time, snooze, skip and earlier notifications, and always reports', async () => {
    const w = world();
    const a = w.makeWindow();
    a.answer('skip');
    await a.auto();
    a.answer('later');
    expect((await a.manual()).outcome).toBe('offered');
    expect((await a.manual()).outcome).toBe('offered');
    a.enabled.value = false;
    expect((await a.manual()).outcome).toBe('offered');
    expect(a.calls).toEqual(['offer 1.1.0', 'offer 1.1.0', 'offer 1.1.0', 'offer 1.1.0']);
    w.shared.latest = 'v1.0.0';
    await a.manual();
    w.shared.latest = new Error('offline');
    await a.manual();
    expect(a.calls.slice(4)).toEqual(['upToDate 1.0.0', 'failed offline']);
  });

  it('after Update now installed a version, windows still running the old one do not offer it again', async () => {
    const w = world();
    const old = w.makeWindow('1.0.0');
    w.advance(1000);
    await old.checker.recordInstalled('1.1.0');
    expect((await old.auto()).outcome).toBe('needsReload');
    expect((await old.manual()).outcome).toBe('needsReload');
    expect(old.calls).toEqual(['needsReload 1.1.0']);
    // A newer release than the installed one is offered.
    w.shared.latest = 'v1.2.0';
    w.advance(HOUR);
    expect((await old.auto()).outcome).toBe('offered');
    // A newer release than the installed one clears the marker.
    expect(w.shared.store.has(KEYS.installedVersion)).toBe(false);
  });

  it('a reloaded window being up to date does not make an old window offer the installed version again', async () => {
    const w = world();
    const old = w.makeWindow('1.0.0');
    w.advance(1000);
    await old.checker.recordInstalled('1.1.0');
    w.advance(1000);
    const reloaded = w.makeWindow('1.1.0');
    for (let h = 0; h < 72; h++) {
      expect((await reloaded.auto()).outcome).toBe('upToDate');
      w.advance(HOUR);
      expect((await old.auto()).outcome).toBe('needsReload');
      w.advance(HOUR);
    }
    expect(old.calls).toEqual([]);
    expect(w.shared.store.get(KEYS.installedVersion)).toBe('1.1.0');
  });

  it('offers the update again in a window that started after the install and still runs an older version', async () => {
    const w = world();
    const old = w.makeWindow('1.0.0');
    w.advance(1000);
    await old.checker.recordInstalled('1.1.0');
    expect(old.checker.awaitingReload()).toBe('1.1.0');
    // The user went back to 1.0.0 (or 1.1.0 went to another profile) and reloaded: another reload does not help.
    w.advance(HOUR);
    const wentBack = w.makeWindow('1.0.0');
    expect(wentBack.checker.awaitingReload()).toBeUndefined();
    expect((await wentBack.auto()).outcome).toBe('offered');
    expect((await wentBack.manual()).outcome).toBe('offered');
    expect(wentBack.calls).toEqual(['offer 1.1.0', 'offer 1.1.0']);
    // A window open since before the install still only needs its reload.
    expect((await old.manual()).outcome).toBe('needsReload');
    // Updating again from there starts over: that window now waits for a reload.
    await wentBack.checker.recordInstalled('1.1.0');
    expect((await wentBack.manual()).outcome).toBe('needsReload');
  });

  it('refuses a tag that is not strictly vMAJOR.MINOR.PATCH[-pre], since it goes into the install command', async () => {
    const w = world({ latest: 'v1.1.0+build.5' });
    const a = w.makeWindow();
    expect((await a.manual()).outcome).toBe('failed');
    expect(a.calls[0]).toMatch(/^failed the latest release's tag is not a version/);
  });

  it('a check time in the future (clock went back) does not block checks', async () => {
    const w = world();
    w.shared.store.set(KEYS.lastCheckTime, w.shared.time + 5 * HOUR);
    const a = w.makeWindow();
    expect((await a.auto()).outcome).toBe('offered');
  });

  it('a scheduled check while one is fetching is skipped; a manual one still runs', async () => {
    const w = world();
    const a = w.makeWindow();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = a.checker.deps.fetchLatestTag;
    let started = false;
    a.checker.deps.fetchLatestTag = async () => {
      started = true;
      await gate;
      return original();
    };
    const first = a.manual();
    for (let i = 0; i < 50 && !started; i++) await Promise.resolve();
    expect(started).toBe(true);
    expect((await a.auto()).outcome).toBe('busy');
    release();
    expect((await first).outcome).toBe('offered');
  });
});

describe('Update now command', () => {
  it('runs the pinned install.sh of that release, and refuses anything but a version tag', () => {
    expect(updateCommand('v1.2.0', false)).toBe(
      'curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/download/v1.2.0/install.sh | bash -s -- v1.2.0',
    );
    expect(updateCommand('v2.0.0-beta.1', true)).toMatch(/\/v2\.0\.0-beta\.1\/install\.sh \| bash -s -- v2\.0\.0-beta\.1 --insiders$/);
    for (const bad of ['1.2.0', 'v1.2', 'v1.2.0; rm -rf ~', 'v1.2.0 && x', 'v1.2.0\n', '$(x)']) {
      expect(() => updateCommand(bad, false), bad).toThrow(/Not a release tag/);
    }
  });
});
