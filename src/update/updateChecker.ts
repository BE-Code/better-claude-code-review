// Decides when to check GitHub for a newer release and whether to offer it.
// No vscode import: everything VS Code does is passed in (see updates.ts), so
// the rules can be unit tested.
//
// State lives in VS Code's globalState, which every window shares, so windows
// do not all check or all notify at once, and it survives restarts and sleep.

import { compareVersions, parseSemVer, stripV } from './semver';

/** The GitHub repository releases come from. Also in install.sh, package.json, README.md and docs/. */
export const REPO = 'BE-Code/Better-Claude-Code-Review';
export const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;
export const RELEASES_PAGE = `https://github.com/${REPO}/releases`;

/** A tag that may go into a shell command: vMAJOR.MINOR.PATCH with an optional pre-release. Same rule as install.sh. */
export const TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The command "Update now" types into a terminal: that release's install.sh, pinned to its version. */
export function updateCommand(tag: string, insiders: boolean): string {
  if (!TAG_RE.test(tag)) throw new Error(`Not a release tag: ${tag}`);
  return `curl -fsSL https://github.com/${REPO}/releases/download/${tag}/install.sh | bash -s -- ${tag}${insiders ? ' --insiders' : ''}`;
}

/** A scheduled check is skipped when any window checked more recently than this. The timer runs hourly. */
export const MIN_CHECK_INTERVAL_MS = 55 * 60 * 1000;
/** "Later" hides the notification this long. */
export const SNOOZE_MS = 24 * 60 * 60 * 1000;
/** A version is not offered again (in any window) this soon after it was shown. */
export const RENOTIFY_MS = 24 * 60 * 60 * 1000;

export const KEYS = {
  lastCheckTime: 'claudeReview.update.lastCheckTime',
  snoozeUntil: 'claudeReview.update.snoozeUntil',
  skippedVersion: 'claudeReview.update.skippedVersion',
  lastNotifiedVersion: 'claudeReview.update.lastNotifiedVersion',
  lastNotifiedTime: 'claudeReview.update.lastNotifiedTime',
  /** Set after "Update now" installed a version this window is not running yet (it needs a reload). */
  installedVersion: 'claudeReview.update.installedVersion',
  /** When it did. A window that started later and still runs an older version will not get there by reloading. */
  installedTime: 'claudeReview.update.installedTime',
} as const;

/** The subset of vscode.Memento used here. */
export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export type UpdateChoice = 'update' | 'later' | 'skip' | undefined;

export interface UpdateUi {
  /** "Version X of ... is available." with Update now, Later, Skip this version. */
  offerUpdate(version: string): PromiseLike<UpdateChoice>;
  /** Manual check only. */
  upToDate(current: string): PromiseLike<void>;
  /** Manual check only: `version` was installed with Update now, and this window still runs the older one. */
  needsReload(version: string): PromiseLike<void>;
  /** Manual check only. Scheduled checks fail silently. */
  checkFailed(reason: string): PromiseLike<void>;
}

export interface UpdateDeps {
  /** The running extension's version, from its package.json. */
  currentVersion: string;
  /** When this window started the extension, on the same clock as `now`. */
  startedAt: number;
  state: StateStore;
  now(): number;
  /** The setting claudeReview.checkForUpdates. Only scheduled checks look at it. */
  enabled(): boolean;
  /** The newest release's tag, like "v1.2.0". Throws on any failure. */
  fetchLatestTag(): Promise<string>;
  ui: UpdateUi;
  /** Installs `version` (no "v"). */
  runUpdate(version: string): PromiseLike<void>;
  log: { info(msg: string): void; warn(msg: string): void };
}

export type CheckOutcome =
  | 'disabled'
  | 'recent'
  | 'busy'
  | 'failed'
  | 'upToDate'
  | 'needsReload'
  | 'skipped'
  | 'snoozed'
  | 'alreadyNotified'
  | 'offered';

export interface CheckResult {
  outcome: CheckOutcome;
  latest?: string;
  /** What the user picked, when a notification was shown and answered. */
  choice?: UpdateChoice;
}

export class UpdateChecker {
  /** A request to GitHub is under way in this window. */
  private fetching = false;

  constructor(public deps: UpdateDeps) {}

  /**
   * Scheduled (manual = false): respects the setting, the shared last check
   * time, snooze, skip and recent notifications, and never shows an error.
   * Manual: checks now, ignores all of those, and always tells the user the outcome.
   * Resolves once the user has answered the notification (if one was shown)
   * and any update it started has finished.
   */
  check(manual: boolean): Promise<CheckResult> {
    if (!manual && this.fetching) return Promise.resolve({ outcome: 'busy' });
    return this.doCheck(manual);
  }

  /** Record that "Update now" installed `version`. The time goes first, so no window sees the new version with an old time. */
  async recordInstalled(version: string): Promise<void> {
    await this.deps.state.update(KEYS.installedTime, this.deps.now());
    await this.deps.state.update(KEYS.installedVersion, version);
  }

  /**
   * The version "Update now" installed that a reload of this window would start.
   * Undefined if there is none, or if this window started after that install and
   * still runs an older version: the user went back to it, or the install went to
   * another VS Code or profile. Reloading does not help then, so updates are offered again.
   */
  awaitingReload(): string | undefined {
    const { state, currentVersion, startedAt } = this.deps;
    const installed = state.get<string>(KEYS.installedVersion);
    const installedAt = state.get<number>(KEYS.installedTime);
    if (!installed || !parseSemVer(installed) || !parseSemVer(currentVersion)) return undefined;
    if (compareVersions(installed, currentVersion) <= 0) return undefined;
    if (typeof installedAt !== 'number' || startedAt > installedAt) return undefined;
    return installed;
  }

  private async doCheck(manual: boolean): Promise<CheckResult> {
    const { state, now, log, ui } = this.deps;
    const current = this.deps.currentVersion;
    if (!parseSemVer(current)) {
      log.warn(`Update check skipped: the running version ${JSON.stringify(current)} is not a version.`);
      return { outcome: 'failed' };
    }
    if (!manual) {
      if (!this.deps.enabled()) return { outcome: 'disabled' };
      const last = state.get<number>(KEYS.lastCheckTime);
      const age = typeof last === 'number' ? now() - last : Infinity;
      // A check time in the future (the clock went back) does not block checks.
      if (age >= 0 && age < MIN_CHECK_INTERVAL_MS) return { outcome: 'recent' };
    }
    // Claim the check before the request, so other windows skip theirs.
    await state.update(KEYS.lastCheckTime, now());

    let tag: string | undefined;
    let failure: string | undefined;
    this.fetching = true;
    try {
      tag = await this.deps.fetchLatestTag();
      // Strict: the tag goes into the install command (build metadata such as v1.2.0+b is refused too).
      if (!TAG_RE.test(tag) || !parseSemVer(tag)) failure = `the latest release's tag is not a version: ${JSON.stringify(tag)}`;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      this.fetching = false;
    }
    if (failure !== undefined || tag === undefined) {
      log.warn(`Update check failed (${manual ? 'manual' : 'scheduled'}): ${failure}`);
      if (manual) await ui.checkFailed(failure ?? 'no answer');
      return { outcome: 'failed' };
    }
    const latest = stripV(tag);

    if (compareVersions(latest, current) <= 0) {
      log.info(`Update check: running ${current}, latest release ${latest}. Up to date.`);
      // installedVersion stays: windows that still run an older version need it until they reload.
      if (manual) await ui.upToDate(current);
      return { outcome: 'upToDate', latest };
    }
    log.info(`Update check: running ${current}, latest release ${latest}.`);

    const installed = this.awaitingReload();
    if (installed && compareVersions(installed, latest) >= 0) {
      log.info(`Version ${installed} is already installed; this window needs a reload to use it.`);
      if (manual) await ui.needsReload(installed);
      return { outcome: 'needsReload', latest };
    }
    // A newer release than the installed one: the marker has done its job. A marker that only
    // this window has outlived stays: windows open since before the install still need it.
    if (installed) await state.update(KEYS.installedVersion, undefined);

    if (!manual) {
      const skipped = state.get<string>(KEYS.skippedVersion);
      if (skipped && parseSemVer(skipped) && compareVersions(latest, skipped) <= 0) return { outcome: 'skipped', latest };
      const snoozeUntil = state.get<number>(KEYS.snoozeUntil);
      if (typeof snoozeUntil === 'number' && now() < snoozeUntil && snoozeUntil - now() <= SNOOZE_MS) {
        return { outcome: 'snoozed', latest };
      }
      const notifiedAt = state.get<number>(KEYS.lastNotifiedTime);
      if (
        state.get<string>(KEYS.lastNotifiedVersion) === latest &&
        typeof notifiedAt === 'number' &&
        now() - notifiedAt >= 0 &&
        now() - notifiedAt < RENOTIFY_MS
      ) {
        return { outcome: 'alreadyNotified', latest };
      }
    }

    // Claim the notification before showing it, so other windows do not show it too.
    await state.update(KEYS.lastNotifiedVersion, latest);
    await state.update(KEYS.lastNotifiedTime, now());
    const choice = await ui.offerUpdate(latest);
    log.info(`Offered version ${latest}; choice: ${choice ?? 'dismissed'}.`);
    if (choice === 'later') {
      await state.update(KEYS.snoozeUntil, now() + SNOOZE_MS);
    } else if (choice === 'skip') {
      await state.update(KEYS.skippedVersion, latest);
    } else if (choice === 'update') {
      await this.deps.runUpdate(latest);
    }
    return { outcome: 'offered', latest, choice };
  }
}
