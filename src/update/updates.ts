// Update checks in VS Code: the timer, the GitHub request, the notification,
// the "Check for Updates" command, and "Update now", which runs install.sh in a
// terminal. The rules for when to check and notify are in updateChecker.ts.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { log } from '../controller/log';
import { KEYS, LATEST_RELEASE_API, RELEASES_PAGE, TAG_RE, UpdateChecker, UpdateChoice, updateCommand } from './updateChecker';

/** Scheduled checks run this often; updateChecker skips one when any window checked in the last 55 minutes. */
const CHECK_EVERY_MS = 60 * 60 * 1000;
/** The first check waits a little after startup, a random time so windows opened together spread out. */
const FIRST_CHECK_MIN_MS = 10_000;
const FIRST_CHECK_SPREAD_MS = 20_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** How long "Update now" waits for install.sh to report back. */
const UPDATE_TIMEOUT_MS = 30 * 60 * 1000;

const BUTTON_UPDATE = 'Update now';
const BUTTON_LATER = 'Later';
const BUTTON_SKIP = 'Skip this version';

/** What install.js writes to the result file (see scripts/install.js). */
interface InstallResult {
  ok: boolean;
  version?: string;
  restartNeeded?: boolean;
  error?: string;
}

export interface Updates {
  checker: UpdateChecker;
  /** "Update now" with any command line and messages; for the integration tests. */
  runInTerminal(version: string, command: string, notify: UpdateNotify): Promise<UpdateRunOutcome>;
}

export function registerUpdates(context: vscode.ExtensionContext): Updates {
  const pkg = context.extension.packageJSON as { version: string; displayName?: string };
  const name = pkg.displayName ?? 'Better Claude Code Review';
  const checker = new UpdateChecker({
    currentVersion: pkg.version,
    startedAt: Date.now(),
    state: context.globalState,
    now: () => Date.now(),
    enabled: () => vscode.workspace.getConfiguration('claudeReview').get<boolean>('checkForUpdates', true) !== false,
    fetchLatestTag: () => fetchLatestTag(pkg.version),
    log,
    ui: {
      offerUpdate: async (version): Promise<UpdateChoice> => {
        const choice = await vscode.window.showInformationMessage(
          `Version ${version} of ${name} is available.`,
          BUTTON_UPDATE,
          BUTTON_LATER,
          BUTTON_SKIP,
        );
        return choice === BUTTON_UPDATE ? 'update' : choice === BUTTON_LATER ? 'later' : choice === BUTTON_SKIP ? 'skip' : undefined;
      },
      upToDate: async (current) => {
        await vscode.window.showInformationMessage(`You're up to date: ${name} ${current} is the latest version.`);
      },
      needsReload: (version) => offerReload(`${name} ${version} is installed. Reload the window to use it.`),
      checkFailed: async (reason) => {
        await vscode.window.showWarningMessage(`Could not check for updates to ${name}: ${reason}`);
      },
    },
    runUpdate: async (version) => {
      const tag = `v${version}`;
      if (!TAG_RE.test(tag)) {
        log.warn(`Not updating: ${JSON.stringify(tag)} is not a release tag.`);
        return;
      }
      if (process.platform === 'win32') {
        // install.sh needs bash; on Windows the release page has the files and steps.
        await vscode.env.openExternal(vscode.Uri.parse(`${RELEASES_PAGE}/tag/${tag}`));
        return;
      }
      await runInTerminal(context, checker, name, version, updateCommand(tag, vscode.env.appName.includes('Insiders')), userNotify(name));
    },
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeReview.checkForUpdates', async () => {
      await checker.check(true);
    }),
  );

  // Scheduled checks only in an installed extension: not under F5 or in tests.
  if (context.extensionMode === vscode.ExtensionMode.Production) {
    const scheduled = () => {
      checker.check(false).catch((err) => log.error('Update check failed', err));
    };
    // The hourly timer starts from the first check, so windows opened together
    // keep the random spread instead of all ticking at the same moment.
    let every: NodeJS.Timeout | undefined;
    const first = setTimeout(() => {
      scheduled();
      every = setInterval(scheduled, CHECK_EVERY_MS);
    }, FIRST_CHECK_MIN_MS + Math.random() * FIRST_CHECK_SPREAD_MS);
    context.subscriptions.push({
      dispose: () => {
        clearTimeout(first);
        if (every) clearInterval(every);
      },
    });
  }
  return { checker, runInTerminal: (version, command, notify) => runInTerminal(context, checker, name, version, command, notify) };
}

/** The latest release's tag_name, from the GitHub API (unauthenticated: 60 requests an hour per IP address). */
async function fetchLatestTag(currentVersion: string): Promise<string> {
  // Integration tests point this at a local server.
  const url = process.env.CLAUDE_REVIEW_UPDATE_API || LATEST_RELEASE_API;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `claude-review-vscode/${currentVersion}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    let detail = '';
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if ((res.status === 403 || res.status === 429) && reset > 0) {
      detail = ` (rate limited until ${new Date(reset * 1000).toLocaleTimeString()})`;
    }
    throw new Error(`GitHub answered HTTP ${res.status}${detail}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error('GitHub answered with something that is not JSON');
  }
  const release = body as { tag_name?: unknown; draft?: unknown; prerelease?: unknown } | null;
  if (!release || typeof release.tag_name !== 'string') throw new Error('the answer has no tag_name');
  // The latest endpoint already leaves these out.
  if (release.draft || release.prerelease) throw new Error(`release ${release.tag_name} is a draft or pre-release`);
  return release.tag_name;
}

async function offerReload(message: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(message, 'Reload Window');
  if (choice) await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

/** What "Update now" tells the user at the end. */
export interface UpdateNotify {
  installed(version: string, restartNeeded: boolean): PromiseLike<void>;
  failed(version: string, terminal: vscode.Terminal): PromiseLike<void>;
}

export type UpdateRunOutcome = 'installed' | 'failed' | 'closed';

function userNotify(name: string): UpdateNotify {
  return {
    installed: async (version, restartNeeded) => {
      if (restartNeeded) {
        const choice = await vscode.window.showInformationMessage(
          `${name} ${version} is installed. VS Code's argv.json changed, so a window reload is not enough: quit VS Code fully (every window), then open it again.`,
          'Quit VS Code',
        );
        if (choice) await vscode.commands.executeCommand('workbench.action.quit');
      } else {
        await offerReload(`${name} ${version} is installed. Reload the window to use it.`);
      }
    },
    failed: async (version, terminal) => {
      const choice = await vscode.window.showWarningMessage(`The update to ${name} ${version} did not complete. The terminal has the details.`, 'Show Terminal');
      if (choice) terminal.show();
    },
  };
}

/**
 * "Update now": run `command` (the release's install.sh) in a terminal the
 * user can see and answer questions in, wait for it to report back through a
 * result file, then offer a window reload, or say a full restart is needed.
 */
async function runInTerminal(
  context: vscode.ExtensionContext,
  checker: UpdateChecker,
  name: string,
  version: string,
  command: string,
  notify: UpdateNotify,
): Promise<UpdateRunOutcome> {
  const dir = context.globalStorageUri.fsPath;
  fs.mkdirSync(dir, { recursive: true });
  const resultFile = path.join(dir, `update-result-${crypto.randomUUID()}.json`);
  const terminal = vscode.window.createTerminal({ name: `${name} Update`, env: { CLAUDE_REVIEW_UPDATE_RESULT: resultFile } });
  terminal.show();
  terminal.sendText(command);
  log.info(`Update to ${version} started in a terminal; waiting for ${resultFile}`);

  const outcome = await waitForResult(resultFile, terminal);
  fs.rmSync(resultFile, { force: true });
  if (outcome.kind === 'result' && outcome.result.ok) {
    const installed = outcome.result.version ?? version;
    const restart = outcome.result.restartNeeded === true;
    log.info(`Update to ${installed} installed${restart ? '; argv.json changed, full restart needed' : ''}.`);
    await checker.recordInstalled(installed);
    await notify.installed(installed, restart);
    return 'installed';
  }
  if (outcome.kind === 'closed') {
    log.info('The update terminal was closed before the update reported back.');
    return 'closed';
  }
  const why =
    outcome.kind === 'result' ? (outcome.result.error ?? 'it failed') : outcome.kind === 'ended' ? `it ended with exit code ${outcome.exitCode ?? 'unknown'}` : 'it did not finish in 30 minutes';
  log.warn(`Update to ${version} did not complete: ${why}`);
  await notify.failed(version, terminal);
  return 'failed';
}

type WaitOutcome =
  | { kind: 'result'; result: InstallResult }
  | { kind: 'ended'; exitCode: number | undefined }
  | { kind: 'closed' }
  | { kind: 'timeout' };

/**
 * Wait until install.sh writes the result file. Also stops when the terminal
 * closes, or when shell integration reports the command ended without writing
 * it (for example curl failed, and bash ran an empty script).
 */
function waitForResult(file: string, terminal: vscode.Terminal): Promise<WaitOutcome> {
  return new Promise((resolve) => {
    const disposables: vscode.Disposable[] = [];
    const timers: NodeJS.Timeout[] = [];
    let done = false;
    const finish = (o: WaitOutcome) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      for (const d of disposables) d.dispose();
      resolve(o);
    };
    const read = (): InstallResult | undefined => {
      try {
        const r = JSON.parse(fs.readFileSync(file, 'utf8')) as InstallResult;
        return r && typeof r.ok === 'boolean' ? r : undefined;
      } catch {
        return undefined; // not there yet, or half written
      }
    };
    const poll = setInterval(() => {
      const r = read();
      if (r) finish({ kind: 'result', result: r });
    }, 1000);
    disposables.push({ dispose: () => clearInterval(poll) });
    timers.push(setTimeout(() => finish({ kind: 'timeout' }), UPDATE_TIMEOUT_MS));
    disposables.push(
      vscode.window.onDidCloseTerminal((t) => {
        if (t !== terminal) return;
        log.info(`Update terminal closed (exit status ${JSON.stringify(t.exitStatus)}).`);
        const r = read();
        finish(r ? { kind: 'result', result: r } : { kind: 'closed' });
      }),
      vscode.window.onDidEndTerminalShellExecution((e) => {
        // The first command in this terminal is ours.
        if (e.terminal !== terminal) return;
        log.info(`Update terminal: command ended (exit code ${e.exitCode ?? 'unknown'}): ${e.execution.commandLine.value}`);
        // The result file is written before the command ends; give the poll a moment anyway.
        timers.push(
          setTimeout(() => {
            const r = read();
            // Closing the terminal also ends the command; that is the user closing it, not a failure.
            const gone = terminal.exitStatus !== undefined || !vscode.window.terminals.includes(terminal);
            finish(r ? { kind: 'result', result: r } : gone ? { kind: 'closed' } : { kind: 'ended', exitCode: e.exitCode });
          }, 1500),
        );
      }),
    );
  });
}

/** Lines for "Show Diagnostics". */
export function updateDiagnostics(context: vscode.ExtensionContext, checker: UpdateChecker): string[] {
  const s = context.globalState;
  const when = (t: number | undefined) => (typeof t === 'number' ? new Date(t).toLocaleString() : 'never');
  const enabled = vscode.workspace.getConfiguration('claudeReview').get<boolean>('checkForUpdates', true) !== false;
  const lines = [
    `Update checks: ${enabled ? 'on' : 'off'}${context.extensionMode === vscode.ExtensionMode.Production ? '' : ' (scheduled checks only run in an installed extension)'}; last check (any window): ${when(s.get<number>(KEYS.lastCheckTime))}`,
  ];
  const notified = s.get<string>(KEYS.lastNotifiedVersion);
  if (notified) lines.push(`  Last offered: ${notified} at ${when(s.get<number>(KEYS.lastNotifiedTime))}`);
  const skipped = s.get<string>(KEYS.skippedVersion);
  if (skipped) lines.push(`  Skipped version: ${skipped}`);
  const snooze = s.get<number>(KEYS.snoozeUntil);
  if (typeof snooze === 'number' && snooze > Date.now()) lines.push(`  Snoozed until: ${when(snooze)}`);
  const installed = checker.awaitingReload();
  if (installed) lines.push(`  Installed, waiting for a reload: ${installed}`);
  return lines;
}
