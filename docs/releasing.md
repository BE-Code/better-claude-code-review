# Releases and updates

For maintainers. For installing and updating as a user, see the [user guide](guide.md).

## Publishing a release

1. In a branch, change `"version"` in `package.json` (for example to `1.2.0`), then run `npm install` so `package-lock.json` picks up the new version. Commit both files and merge the pull request.
2. On GitHub, open **Actions > Release > Run workflow**, keep the branch on `main`, and run it. Or from a terminal: `gh workflow run release.yml --ref main`.

[.github/workflows/release.yml](../.github/workflows/release.yml) only runs when started by hand. It refuses any branch but `main`, and a version whose tag `v<version>` already exists. It then runs `npm ci` and `npm run package` (type check, unit tests, bundle) in a job whose token can only read. A second job, the only one whose token can write, creates the tag on the exact commit that was built and a GitHub Release with generated notes and three assets:

| Asset | What it is |
| --- | --- |
| `install.sh` | The installer. `releases/latest/download/install.sh` always serves the newest one. |
| `claude-review-X.Y.Z.tar.gz` | A `claude-review-X.Y.Z/` folder with the `.vsix`, `install.js`, `uninstall.js`, `hook.js`, `README.md` and `LICENSE`. `install.sh` downloads this. |
| `claude-review-X.Y.Z.vsix` | For installing by hand. |

A version with a pre-release part (`1.2.0-beta.1`) is published as a pre-release, which the update check ignores. The workflow uses only the built-in `GITHUB_TOKEN`, does not keep it in the checkout, and pins every action to a commit SHA. The integration tests are not run there (they need a VS Code window); run them before releasing.

**Deviation from the spec:** the spec had `install.sh` install from GitHub's source archive of the tag. The source has no built extension: turning it into a `.vsix` needs `npm ci` (about 160 dev packages), a TypeScript build and `vsce` on the user's machine. So the workflow builds once and attaches the bundle, and `install.sh` downloads that instead. The URLs for `install.sh` itself are as specified.

## install.sh

`install.sh [vX.Y.Z] [--insiders] [--dry-run] [--yes]` checks for `curl`, `tar` and Node.js 18 or later, resolves the latest tag from `https://api.github.com/repos/BE-Code/Better-Claude-Code-Review/releases/latest` when no version is given, downloads and unpacks the bundle into a temporary folder (deleted on exit), and runs `node install.js` from it with the other options. Everything runs inside a `main` function called on the last line, so `curl ... | bash` has read the whole script before any of it runs, and `install.js` reads its answers from `/dev/tty`, not from the piped script. The tag must match `vMAJOR.MINOR.PATCH[-pre]` because it goes into URLs and a shell command.

`install.js` is what makes a re-run safe:

- `code --install-extension --force` runs first and replaces the installed version. VS Code deletes the old version's folder once no window runs it. If VS Code refuses the package, nothing else has changed, so the old hook still matches the old extension.
- `~/.claude-review/bin/` then ends up holding exactly this version's `hook.js` and `uninstall.js`. Each is written to a temporary name and renamed, so a hook call during the update never finds a missing or partial file; anything else in the folder is deleted (it refuses a `bin` that is a symlink).
- Our hook entries are found by their command (it runs `.claude-review/bin/hook.js`). If they are exactly right nothing is written. Otherwise every one of ours is removed, from any event (duplicates, and events an older version used), and the current ones are added. Other hooks and comments stay, though `jsonc-parser` may reformat the array it inserts into. Both config files are checked before anything changes and read again just before each is written.
- `enable-proposed-api` ends up a list with our ID exactly once. Other IDs and comments stay; a missing file is created.
- It asks to quit VS Code only when `argv.json` has to change (VS Code reads it only at startup), and never inside VS Code's own terminal (`TERM_PROGRAM=vscode`), where quitting would kill it. At the end it prints whether a full restart is needed (`argv.json` changed) or a window reload is enough.
- `--result-file <file>` writes `{ "ok": true, "version", "argvChanged", "restartNeeded" }` or `{ "ok": false, "error" }`. `install.sh` passes it on when `CLAUDE_REVIEW_UPDATE_RESULT` is set, and writes `{ "ok": false }` itself when it fails before `install.js` runs.

`test/installSh.test.ts` runs `install.sh` twice (from a file and piped into bash) over a clean home and over a messy earlier install, with a fake release on `file://` URLs (`CLAUDE_REVIEW_API_URL`, `CLAUDE_REVIEW_DOWNLOAD_URL`), a fake `code`, and `CLAUDE_REVIEW_INSTALL_HOME`, and compares every file's hash after each run.

## Update checks in the extension

`src/update/updateChecker.ts` decides, `src/update/updates.ts` does the VS Code parts.

- When: about 10 to 30 seconds after activation (a random delay, so windows opened together spread out), then every hour from that first check. A scheduled check is skipped if any window checked in the last 55 minutes (`claudeReview.update.lastCheckTime` in `globalState`, which all windows share and which survives restarts and sleep). The time is written before the request, so other windows skip theirs. Scheduled checks only run in an installed extension (`ExtensionMode.Production`), not under F5 or in tests.
- How: `GET https://api.github.com/repos/BE-Code/Better-Claude-Code-Review/releases/latest` with `Accept: application/vnd.github+json` and a `User-Agent`, unauthenticated (60 requests an hour per IP address), 15 second timeout. `tag_name` is compared with the running version by semver precedence (`src/update/semver.ts`). Any failure is logged to the **Claude Review** output channel and nothing is shown.
- Notification: "Version X.Y.Z of Better Claude Code Review is available." with **Update now**, **Later** (`snoozeUntil`, 24 hours) and **Skip this version** (`skippedVersion`, until a newer one). Before showing it, `lastNotifiedVersion` and `lastNotifiedTime` are written; another window does not show the same version within 24 hours, which also covers a notification dismissed without a choice.
- **Update now** opens a terminal named "Better Claude Code Review Update" and types `curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/download/vX.Y.Z/install.sh | bash -s -- vX.Y.Z` (plus `--insiders` in Insiders), with `CLAUDE_REVIEW_UPDATE_RESULT` in the terminal's environment pointing into the extension's global storage. It waits for that file (or for shell integration to report the command ended without it, or the terminal to close), then offers **Reload Window**, or says a full restart is needed when `argv.json` changed. It stores `installedVersion` and `installedTime`, so windows open since before the install say "reload" instead of offering the update again. A window that started after the install and still runs an older version (the user went back to it, or the install went to another profile) ignores them and offers the update as usual, since a reload would not help. A window waiting for its reload clears `installedVersion` when a newer release than it comes out. On Windows it opens the release page instead. The terminal is the user's default profile, so a profile that does not start a local shell (one that attaches to tmux or connects over SSH) breaks this.
- **Claude Review: Check for Updates** checks at once, ignores the last check time, snooze, skip and the setting, and always reports: the offer, "You're up to date", "installed, reload", or why the check failed.
- `claudeReview.checkForUpdates` (default on) turns the scheduled checks off. **Show Diagnostics** lists the update state.

`test/update.test.ts` covers the rules with a fake clock and shared state for several windows. Two integration tests ("Updates: ...") run the real request against a local server (`CLAUDE_REVIEW_UPDATE_API`) with the real `globalState`, and the terminal and result-file handshake with stand-in commands (installed, restart needed, failed, terminal closed, ended without a result). Only the real `install.sh` download inside that terminal is left to check by hand.

## Protecting main and releases (one-time, by hand)

Every installed copy runs the latest release's `install.sh` when its user clicks **Update now**, so publishing a release is as powerful as merging to `main`. `.github/CODEOWNERS` makes the owner the code owner of everything. In the repository's **Settings > Rules > Rulesets**:

1. A branch ruleset for `main`:
   - Require a pull request before merging.
   - Require review from Code Owners.
   - Require status checks to pass: add `test`, the job in [.github/workflows/test.yml](../.github/workflows/test.yml) (it can be picked once it has run on a pull request).
   - Bypass list: Repository admin only, so the owner can merge their own pull requests (GitHub does not allow approving your own).
2. A tag ruleset for `v*` (`refs/tags/v*`): restrict updates and deletions, with the same admin-only bypass, so a released tag cannot be moved. Leave creations open: the workflow creates the tag with `GITHUB_TOKEN`. A tag pushed by hand publishes nothing; it only makes the workflow refuse that version.
3. In **Settings > General > Releases**, turn on immutable releases if it is offered, so assets of a published release cannot be replaced.

Collaborators and contributors from forks then cannot push to `main` directly, and need the owner's approval to merge. Note that anyone with write access can run the workflow, and can create or edit releases by hand in the GitHub UI or API: give write access only to people you would trust to publish. To require your approval for each run as well, create an environment (for example `release`) with yourself as required reviewer and add `environment: release` to the `publish` job.
