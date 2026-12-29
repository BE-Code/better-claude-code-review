# Claude Edit Review (development)

A VS Code extension that shows every edit Claude Code makes as inline changes, including files its terminal commands change in a Git repository. You keep or undo them per change or per file, without Git. It uses VS Code proposed APIs, enabled through `argv.json`, and Claude Code hooks, so it is not published to the Marketplace: `install.sh` installs it from a GitHub release, and the extension offers updates (see [Releases and updates](#releases-and-updates)).

User-facing install and usage notes are in [scripts/RELEASE_README.md](scripts/RELEASE_README.md), which ships next to the `.vsix`.

**Tested engine:** VS Code 1.151.0 Stable, macOS arm64 (2026-12-16). Proposed API types in `src/proposed/types/` were downloaded for that tag with `npx @vscode/dts dev 1.151.0`.

## How it works

There is no daemon. Claude Code runs `hook.js` before and after each Edit, Write and Bash call. For an edit, the hook snapshots the file the first time Claude touches it and writes small event files into `~/.claude-review/store/`. The extension watches that folder, and polls it every 2 seconds as a backup.

```
Claude Code ──PreToolUse──▶ hook.js pre ──▶ store/baselines/<key>.json (first edit only)
            │                               store/events/<ts>-<key>-pre.json
            ├─ writes the file
            └─PostToolUse─▶ hook.js post ─▶ store/events/<ts>-<key>-post.json (with content hash)

VS Code extension: reads events, recomputes hunks (baseline vs current), draws them, applies Keep/Undo.
```

### Terminal commands (Bash)

For a Bash (or PowerShell) call the hook snapshots the whole Git working tree before and after the command, and compares the two to find the files the command changed:

```
Claude Code ──PreToolUse──▶ hook.js pre ──▶ git add -A; git write-tree   (private index and objects in store/bash/<id>/)
            │                               store/events/<ts>-<id>-bash-pre.json   (opens a "Bash window")
            ├─ runs the command
            └─PostToolUse or ─▶ hook.js post ─▶ git add -A; git write-tree; git diff-tree before after
              PostToolUseFailure              for each changed file: baselines/<key>.json (content before, unless one exists)
                                                                     events/<ts>-<key>-post.json (as for an edit)
                                              events/<ts>-<id>-bash-post.json   (closes the window); delete store/bash/<id>/
```

Git runs with `GIT_INDEX_FILE` and `GIT_OBJECT_DIRECTORY` pointing into `store/bash/<id>/` (the user's index is copied there with its modification time kept) and the repository's object folder as an alternate, so nothing in the user's repository is written. `hook/hook.js` explains each step. `<id>` is the `tool_use_id`. It only works when Claude's working folder is inside a Git repository; elsewhere Bash calls are skipped and logged.

> Changes Claude makes through terminal commands (for example `sed`, formatters or scripts) are only captured when the project folder is a Git repository, and only for files not ignored by `.gitignore`. In other folders those changes are missed, but edits made with Claude's file editing tools are still reviewed. Capturing never changes your repository: not your staging area, stash, branches or files. Snapshots are kept in `~/.claude-review` and deleted after each command. To turn this off, or to change how many files one command may change before they are left out of the review, use the settings **Claude Review: Capture Bash Edits** and **Claude Review: Max Bash Files**.

Known limits:

- Only works when Claude's working folder is inside a Git repository, and only for files not ignored by `.gitignore`.
- Changes inside submodules, and symlinks, are not captured.
- Files with a Git filter attribute (Git LFS, nbstripout, git-crypt and similar) are not captured. Git still runs their clean filters during snapshots, and Git LFS then copies a changed LFS file into `.git/lfs/objects`.
- Changes that only touch line endings are not seen when Git converts line endings (`core.autocrlf` or `text` attributes).
- Changes outside the repository the command started in are not captured.
- Commands run in the background (`run_in_background`) are not captured. A command that times out is captured up to its timeout (Claude Code moves it to the background).
- Anything else that writes files while the command runs, such as the user saving a file or format on save, is counted as Claude's change. The user can Keep it.
- A file a command stops ignoring (it changed `.gitignore`, or checked out another branch) is not captured: its inode time (ctime) is older than the command, so the hook knows it was not created. If the command also changes it, it shows up as new, and Undo would delete it after asking.
- Files marked `skip-worktree` or `assume-unchanged` in the user's index are not captured (the private index keeps those bits).
- `git` must be on the `PATH` Claude Code runs hooks with. If it is missing, the hook logs `git not found on PATH`.
- Git keeps the content under `.git` byte for byte, but it may refresh the modification time of an existing object it would otherwise write again (and of `sharedindex.*` with a split index). That can delay pruning of unreachable objects and wake tools that watch `.git`.
- A call that never gets its post hook (Esc, or a denied permission) leaves `store/bash/<id>/` for 24 hours, with a private copy of every untracked, non-ignored file whose content Git did not have yet.
- An untracked file that is not ignored, and whose content Git does not have yet, is copied into the private object folder on every Bash call (then deleted). A large one makes every snapshot slow; a Git command that takes over 10 seconds means that call is not captured.

The extension copies two settings, `claudeReview.captureBashEdits` and `claudeReview.maxBashFiles`, to `~/.claude-review/config.json`, which the hook reads on every Bash call. Bash events are not deleted after handling, because another window on the same repository may need them; the age-based cleanup removes them. A window acts on a Bash event when the repository and one of its workspace folders overlap (either contains the other).

| Path | What it is |
| --- | --- |
| `hook/hook.js` | The hook. Node standard library only, always exits 0 with no output, writes atomically. |
| `src/model/` | Pure TypeScript review model, no `vscode` import. Holds baseline and current text and recomputes hunks. |
| `src/store/` | Reads and writes the store. Mirrors the hook's layout and key function. |
| `src/controller/` | Tracks files, processes events, decides whose change each document edit is, and carries out Keep and Undo. |
| `src/ui/` | Decorations, status bar, review list, commands, and the stable fallbacks (CodeLens, deleted-lines marker). |
| `src/proposed/` | The only code that touches proposed APIs: capability probe, insets (toolbar and removed lines above each change), quick diff, type files. |
| `src/update/` | Update checks against GitHub releases, and "Update now" (`updateChecker.ts` has the rules and no `vscode` import). |
| `scripts/` | Installer, uninstaller (bundled to single files), packaging. |
| `install.sh` | Downloads a release's bundle and runs its `install.js`. Attached to every release. |
| `.github/` | The release workflow, the pull request tests and `CODEOWNERS`. |
| `test/` | Unit tests (vitest) and integration tests that run inside VS Code. |

### Whose change is it?

Claude only writes to disk, so its edits reach an open document as a reload (or a Revert), after which the document has no unsaved changes and equals the file on disk. Typing leaves the document dirty, but VS Code 1.151 reports the first edit of a clean document as not dirty in its change event (the dirty state follows in a second, empty event). That edit is not on disk, though, and the disk still equals the text before it. So a document change is treated as **Claude's** (it changes only the current text, so it shows up for review) when, after the change, the document is not dirty, the change looks like a reload (the document now equals the file on disk, or the disk differs from the text before the change, for a reload VS Code handled late; line endings ignored), and:

- a pre event for the file has no post yet (expires after 60 s), or
- the document text matches the file content after one of Claude's recent edits. Each post event carries `contentHashNormalized`, a SHA-256 of the content with every line ending as `\n` (VS Code normalises mixed line endings on load). The last 50 per file are remembered, or
- one of Claude's terminal commands is running in a Git repository that contains the file (a "Bash window", from `bash-pre` to `bash-post`, at most 11 minutes). The command's post events come only after it ends, and VS Code reloads the file before that.

Before deciding, the extension looks at the events folder synchronously if it changed, because VS Code can reload a file before the watcher reports the hook's event.

Everything else is the **user's**. A user change outside every hunk is applied to the baseline too, so it never becomes a hunk. A change touching a hunk changes only the current text.

Undo and Redo are mirrored, not classified. The model keeps a history of its states (current text hash and baseline) for every recorded change. When VS Code's Undo or Redo lands on a recorded state, the model restores that state's baseline, so **Edit > Undo** brings back an undone hunk, and Undo then Redo of Claude's reload shows Claude's change again. Keep is never undone this way.

A file whose review is finished stays tracked, with its baseline, while it is in an editor tab or has unsaved changes, because VS Code's Undo can still bring changes back. It leaves the review list at once and is dropped (baseline deleted) when its tab closes. When a document closes or opens, the disk content is compared with the model: a change that matches one of Claude's hashes is Claude's, anything else is the user's (for example unsaved typing discarded with Don't Save). An unsaved document VS Code reopens (hot exit, language change) keeps its edits as the user's.

### Deviations from the build plan

- Hunks come from `diffArrays` in npm `diff`, run on our own line split, instead of `diffLines`. It is the same Myers diff, but our split matches VS Code's line numbering (a lone `\r` is a line break in VS Code).
- `MultiEdit` is kept in the hook matcher, but the current Claude Code docs no longer list it. The matcher is a regex, so a missing tool name is harmless.
- The hook command uses an absolute, quoted path to `hook.js` instead of `~`. The docs do not say `~` expands on Windows. The installer writes `node` if it is on `PATH`, otherwise the absolute path of the Node that ran the installer.
- Event files are deleted by the window whose workspace contains the file. Events for files outside a window's workspace are left for other windows and cleaned up after 10 minutes. Deleting every event would break a second VS Code window.
- The proposed API probe makes a harmless call. In VS Code 1.151 the proposal check runs inside each function, so reading the property is not enough.
- After Undo on a file with no unsaved changes, the file is saved so disk matches what you see, with **Save without Formatting**, so format on save and whitespace trimming cannot change the restored text. That command saves only the active editor, so an Undo in a background tab (from the review list or Undo All Files) leaves that file unsaved. Undo in a file that is not open writes the file on disk directly, keeping its BOM and permissions. The edit in an open file stays on the undo stack.
- An empty file Claude creates has no hunks. It stays in the review list (shown as "new empty file") until Keep All, or Undo All, which deletes it.
- `uninstall.js --yes` keeps `~/.claude-review/` if it holds pending reviews.

Bash capture (v2):

- **Checked with Claude Code 2.1.353 on 2026-12-21** (a hook that logs its input, `claude -p --settings` in a scratch Git repository, `CLAUDE_REVIEW_HOME` in a temp folder; Esc was sent as the SDK's `interrupt` control request, which is what the Esc key does):
  1. `tool_use_id` is the same in the PreToolUse and the PostToolUse or PostToolUseFailure input of one Bash call.
  2. A command that exits non-zero fires **PostToolUseFailure** (`error: "Exit code 3"`, `is_interrupt: false`), not PostToolUse. A command that hits its `timeout` is **not** killed: Claude Code moves it to the background and fires **PostToolUse** at the timeout, with `tool_response.backgroundTaskId`. The command keeps running and may keep writing. The post hook captures what changed until then and logs that later changes are missed. Esc during a command fires neither event and kills the command. A Bash call that is denied permission fires PreToolUse (it runs before the permission check) and nothing after it.
  3. With `run_in_background: true`, PostToolUse fires at launch (40 ms after PreToolUse, with `backgroundTaskId`), long before the command ends. The pre hook skips these calls.
  4. `cwd` follows an earlier `cd`, in the next call's PreToolUse and already in the PostToolUse of the call that ran `cd`. A `cd` outside the project is reset, and `cwd` stays the project folder. The post hook uses the repository recorded at pre time, so this does not matter to it.
- After Esc, or a denied Bash call, the extension's Bash window stays open until its 11 minute timeout (and the hook's `store/bash/<id>/` folder until the next Bash call 24 hours later). Meanwhile a reload of a file under review in that repository (for example after your own `git checkout`) shows up as Claude's change instead of being folded into the baseline. Claude Code 2.1.335 added an `Interrupt` hook event (Esc, and a denial that ends the turn); a hook entry for it could close the window early. Not done: it is outside the build plan.
- Classification also requires the change to look like a reload (see "Whose change is it?"), because the plan's assumption that typing makes the document dirty does not hold for the first keystroke. This fixes a v1 bug too: the first keystroke in a clean file while Claude's Edit was pending counted as Claude's.
- `maxFiles` is read from `config.json` at pre time and kept in `state.json`, so a call uses the settings it started with.
- The hook also passes `-c core.fsmonitor=false -c core.splitIndex=false -c core.safecrlf=false -c core.hooksPath=<a folder that does not exist> -c gc.auto=0 -c maintenance.auto=false` to Git: no fsmonitor daemon or data, never a shared index file written into `.git`, no snapshot refused over line endings, and none of the user's Git hooks (`post-index-change` runs on every index write, even to a private index).
- Git is started in the review home with `-C <repository>`, never with the repository as its working folder: on Windows a bare `git` is looked up in the working folder before `PATH`, so a `git.exe` inside a repository would run.
- `git add -A --ignore-errors`: a file Git cannot read (no permission, a nested repository with no commit) keeps its old entry instead of failing the whole snapshot. `git add` then exits 1, which the hook accepts.
- The post hook skips a changed path whose real path is not where the repository says (a folder replaced by a symlink), and anything inside the review home when that is inside the repository (also left out of `git add`).
- An added path (`A`) whose ctime is older than the start of the pre hook existed before the command and was ignored then; it is skipped instead of being recorded as a file Claude created.
- Before content comes from `git cat-file --filters`, and the plain blob is read only when the filtered content has CRLF line endings. When the two differ, the form whose line endings match the file after the command is used.
- The plan's same-second test (`echo aaaa > f; git add f`, pre, `echo bbbb > f`, post) also passes without keeping the index copy's modification time: everything happens in one second, so Git re-checks the entry anyway. A second test covers the case the kept time does protect: a same-size change made in the second the user's index was written, with the pre hook a second later. It fails without the fix.
- Documents VS Code keeps after their tab closes can fall behind the file on disk, so only a document in an editor (or with unsaved changes) is trusted as the file's text. Otherwise the model follows the disk and is marked `detached` while the old document's text differs; the next change to that document resyncs from its whole text. v1 trusted such documents, so a post event handled before their reload could drop a changed file unreviewed.
- A file a command deletes is shown as deleted even while its tab is open (VS Code keeps showing the old text, without highlights). A file shown as deleted that appears on disk again is picked up on the next 2-second poll (or when its old document reloads) and compared with its baseline, as the user's change.
- A reload can be stale: the file changed again before VS Code handled it. A change to a clean document therefore also counts as a reload when the disk differs from the model's text before the change, which typing never causes.
- A `bash-too-many` warning older than 2 minutes (for example, found when a window starts) is only logged. **Show Command** on the warning shows the command in a dialog.
- PowerShell is matched and handled like Bash, but was not tested (no Windows machine).

## Develop

```sh
npm install
npm run build        # bundle to dist/
npm test             # unit tests: model, hook, installer JSON editing, F5 setup
npm run typecheck
node test/integration/run.mjs            # integration tests in VS Code, with and without proposed APIs
node test/integration/run.mjs stable     # one mode only
CR_ONLY="Bash:" node test/integration/run.mjs proposed   # only tests whose name contains the text
npm run package      # typecheck, test, bundle, then release/ with the .vsix, installer, hook and README
```

To try it with F5, first copy `.env.example` to `.env` (not committed) and set `CLAUDE_REVIEW_TEST_FOLDER` to a folder outside this repository, for Claude Code to work in. Then press F5 and choose **Run Extension**. Before each launch, `npm run dev:setup` ([scripts/dev-setup.mjs](scripts/dev-setup.mjs)) runs, then the build:

- With no test folder set, it fails, and VS Code reports the failed task instead of launching (unless you choose **Debug Anyway**).
- It creates the folder if it does not exist, and runs `git init` there if it is not in a Git repository (terminal command capture needs one).
- It writes the current hook entries, pointing at `hook/hook.js` in this repository, to the folder's `.claude/settings.local.json`. Only the `hooks` key is replaced; other settings stay. `~/.claude/settings.json` is not touched.

In the window that opens, open the test folder and start a new Claude Code session there. A session started before the hooks changed may not use them.

`.vscode/launch.json` passes `--enable-proposed-api=be-code.claude-review`; without it, proposed APIs stay blocked even under F5. **Run Extension (no proposed APIs)** exercises the fallbacks. Under F5 the extension and the hook share the real store, `~/.claude-review/`.

The integration tests launch the installed VS Code (or `VSCODE_PATH`) with a throwaway profile, workspace and store (`CLAUDE_REVIEW_HOME`). They simulate Claude by calling the real hook around disk writes, then drive the extension's commands and VS Code's Undo. The Bash tests make a Git repository in `workspace/repo/` and run the real hook's Bash path around their writes. The extension's log is in the profile, under `user/logs/*/window1/exthost/be-code.claude-review/`.

A Marketplace build would remove `enabledApiProposals` from `package.json` and the `src/proposed/` folder. The fallbacks then take over.

## Releases and updates

### Publishing a release

1. In a branch, change `"version"` in `package.json` (for example to `1.2.0`), then run `npm install` so `package-lock.json` picks up the new version. Commit both files and merge the pull request.
2. On GitHub, open **Actions > Release > Run workflow**, keep the branch on `main`, and run it. Or from a terminal: `gh workflow run release.yml --ref main`.

[.github/workflows/release.yml](.github/workflows/release.yml) only runs when started by hand. It refuses any branch but `main`, and a version whose tag `v<version>` already exists. It then runs `npm ci` and `npm run package` (type check, unit tests, bundle) in a job whose token can only read. A second job, the only one whose token can write, creates the tag on the exact commit that was built and a GitHub Release with generated notes and three assets:

| Asset | What it is |
| --- | --- |
| `install.sh` | The installer. `releases/latest/download/install.sh` always serves the newest one. |
| `claude-review-X.Y.Z.tar.gz` | A `claude-review-X.Y.Z/` folder with the `.vsix`, `install.js`, `uninstall.js`, `hook.js` and `README.md`. `install.sh` downloads this. |
| `claude-review-X.Y.Z.vsix` | For installing by hand. |

A version with a pre-release part (`1.2.0-beta.1`) is published as a pre-release, which the update check ignores. The workflow uses only the built-in `GITHUB_TOKEN`, does not keep it in the checkout, and pins every action to a commit SHA. The integration tests are not run there (they need a VS Code window); run them before releasing.

**Deviation from the spec:** the spec had `install.sh` install from GitHub's source archive of the tag. The source has no built extension: turning it into a `.vsix` needs `npm ci` (about 160 dev packages), a TypeScript build and `vsce` on the user's machine. So the workflow builds once and attaches the bundle, and `install.sh` downloads that instead. The URLs for `install.sh` itself are as specified.

### install.sh

`install.sh [vX.Y.Z] [--insiders] [--dry-run] [--yes]` checks for `curl`, `tar` and Node.js 18 or later, resolves the latest tag from `https://api.github.com/repos/BE-Code/Better-Claude-Code-Review/releases/latest` when no version is given, downloads and unpacks the bundle into a temporary folder (deleted on exit), and runs `node install.js` from it with the other options. Everything runs inside a `main` function called on the last line, so `curl ... | bash` has read the whole script before any of it runs, and `install.js` reads its answers from `/dev/tty`, not from the piped script. The tag must match `vMAJOR.MINOR.PATCH[-pre]` because it goes into URLs and a shell command.

`install.js` is what makes a re-run safe:

- `code --install-extension --force` runs first and replaces the installed version. VS Code deletes the old version's folder once no window runs it. If VS Code refuses the package, nothing else has changed, so the old hook still matches the old extension.
- `~/.claude-review/bin/` then ends up holding exactly this version's `hook.js` and `uninstall.js`. Each is written to a temporary name and renamed, so a hook call during the update never finds a missing or partial file; anything else in the folder is deleted (it refuses a `bin` that is a symlink).
- Our hook entries are found by their command (it runs `.claude-review/bin/hook.js`). If they are exactly right nothing is written. Otherwise every one of ours is removed, from any event (duplicates, and events an older version used), and the current ones are added. Other hooks and comments stay, though `jsonc-parser` may reformat the array it inserts into. Both config files are checked before anything changes and read again just before each is written.
- `enable-proposed-api` ends up a list with our ID exactly once. Other IDs and comments stay; a missing file is created.
- It asks to quit VS Code only when `argv.json` has to change (VS Code reads it only at startup), and never inside VS Code's own terminal (`TERM_PROGRAM=vscode`), where quitting would kill it. At the end it prints whether a full restart is needed (`argv.json` changed) or a window reload is enough.
- `--result-file <file>` writes `{ "ok": true, "version", "argvChanged", "restartNeeded" }` or `{ "ok": false, "error" }`. `install.sh` passes it on when `CLAUDE_REVIEW_UPDATE_RESULT` is set, and writes `{ "ok": false }` itself when it fails before `install.js` runs.

`test/installSh.test.ts` runs `install.sh` twice (from a file and piped into bash) over a clean home and over a messy earlier install, with a fake release on `file://` URLs (`CLAUDE_REVIEW_API_URL`, `CLAUDE_REVIEW_DOWNLOAD_URL`), a fake `code`, and `CLAUDE_REVIEW_INSTALL_HOME`, and compares every file's hash after each run.

### Update checks in the extension

`src/update/updateChecker.ts` decides, `src/update/updates.ts` does the VS Code parts.

- When: about 10 to 30 seconds after activation (a random delay, so windows opened together spread out), then every hour from that first check. A scheduled check is skipped if any window checked in the last 55 minutes (`claudeReview.update.lastCheckTime` in `globalState`, which all windows share and which survives restarts and sleep). The time is written before the request, so other windows skip theirs. Scheduled checks only run in an installed extension (`ExtensionMode.Production`), not under F5 or in tests.
- How: `GET https://api.github.com/repos/BE-Code/Better-Claude-Code-Review/releases/latest` with `Accept: application/vnd.github+json` and a `User-Agent`, unauthenticated (60 requests an hour per IP address), 15 second timeout. `tag_name` is compared with the running version by semver precedence (`src/update/semver.ts`). Any failure is logged to the **Claude Review** output channel and nothing is shown.
- Notification: "Version X.Y.Z of Claude Edit Review is available." with **Update now**, **Later** (`snoozeUntil`, 24 hours) and **Skip this version** (`skippedVersion`, until a newer one). Before showing it, `lastNotifiedVersion` and `lastNotifiedTime` are written; another window does not show the same version within 24 hours, which also covers a notification dismissed without a choice.
- **Update now** opens a terminal named "Claude Edit Review Update" and types `curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/download/vX.Y.Z/install.sh | bash -s -- vX.Y.Z` (plus `--insiders` in Insiders), with `CLAUDE_REVIEW_UPDATE_RESULT` in the terminal's environment pointing into the extension's global storage. It waits for that file (or for shell integration to report the command ended without it, or the terminal to close), then offers **Reload Window**, or says a full restart is needed when `argv.json` changed. It stores `installedVersion` and `installedTime`, so windows open since before the install say "reload" instead of offering the update again. A window that started after the install and still runs an older version (the user went back to it, or the install went to another profile) ignores them and offers the update as usual, since a reload would not help. A window waiting for its reload clears `installedVersion` when a newer release than it comes out. On Windows it opens the release page instead. The terminal is the user's default profile, so a profile that does not start a local shell (one that attaches to tmux or connects over SSH) breaks this.
- **Claude Review: Check for Updates** checks at once, ignores the last check time, snooze, skip and the setting, and always reports: the offer, "You're up to date", "installed, reload", or why the check failed.
- `claudeReview.checkForUpdates` (default on) turns the scheduled checks off. **Show Diagnostics** lists the update state.

`test/update.test.ts` covers the rules with a fake clock and shared state for several windows. Two integration tests ("Updates: ...") run the real request against a local server (`CLAUDE_REVIEW_UPDATE_API`) with the real `globalState`, and the terminal and result-file handshake with stand-in commands (installed, restart needed, failed, terminal closed, ended without a result). Only the real `install.sh` download inside that terminal is left to check by hand.

### Protecting main and releases (one-time, by hand)

Every installed copy runs the latest release's `install.sh` when its user clicks **Update now**, so publishing a release is as powerful as merging to `main`. `.github/CODEOWNERS` makes the owner the code owner of everything. In the repository's **Settings > Rules > Rulesets**:

1. A branch ruleset for `main`:
   - Require a pull request before merging.
   - Require review from Code Owners.
   - Require status checks to pass: add `test`, the job in [.github/workflows/test.yml](.github/workflows/test.yml) (it can be picked once it has run on a pull request).
   - Bypass list: Repository admin only, so the owner can merge their own pull requests (GitHub does not allow approving your own).
2. A tag ruleset for `v*` (`refs/tags/v*`): restrict updates and deletions, with the same admin-only bypass, so a released tag cannot be moved. Leave creations open: the workflow creates the tag with `GITHUB_TOKEN`. A tag pushed by hand publishes nothing; it only makes the workflow refuse that version.
3. In **Settings > General > Releases**, turn on immutable releases if it is offered, so assets of a published release cannot be replaced.

Collaborators and contributors from forks then cannot push to `main` directly, and need the owner's approval to merge. Note that anyone with write access can run the workflow, and can create or edit releases by hand in the GitHub UI or API: give write access only to people you would trust to publish. To require your approval for each run as well, create an environment (for example `release`) with yourself as required reviewer and add `environment: release` to the `publish` job.

## Things to verify by eye

The automated tests cannot see the screen. Settled from VS Code 1.151's source:

- **Inset line offset.** `createWebviewTextEditorInset(editor, line, …)` becomes a view zone with `afterLineNumber = line + 1` (1-based), so the inset sits *below* zero-based `line`. `INSET_LINE_OFFSET = -1` in `src/proposed/insetRenderer.ts` puts the inset (toolbar, then removed lines) above the hunk. `-1` (top of file) becomes `afterLineNumber 0`, above line 1.
- **`editor/content` arguments.** The floating toolbar passes the editor's document URI to the command and evaluates `when` in the editor's own context, so `resourcePath in claudeReview.pendingPaths` should work per editor in split view. It is placed bottom right.

Still to check by eye:

- Inset position and height, while scrolling, with word wrap on, and at different zoom levels.
- Where the `editor/content` buttons appear, whether icon items show only the icon and text items show their title, and whether the two groups make one bar with a separator or two bars.
- On a file with nothing to review, while another file has changes: the bar shows only **Review Next File** (primary) and **Keep All Changes**, and it switches to the full bar as soon as the file gets changes (and back once they are all kept or undone).
- The inset toolbar: button sizes against the line height at different font sizes, and the colours in light, dark and high contrast themes. Its buttons sit at the right edge of the visible area, measured inside the webview with an `IntersectionObserver` because an inset is as wide as the editor's scroll width. The integration tests check the measured edge, including with a long line and after scrolling sideways; check by eye that the buttons do not lag or jump while scrolling.
- That a click on a toolbar button hands keyboard focus back to the editor without a flicker.
- How the stable CodeLens line looks with VS Code's `|` separators. Are the chevrons easy to click, and does `3 of 21` read as plain text?
- Classification relies on a document reloaded from disk reporting `isDirty: false` in its change event. The integration tests check this in VS Code 1.151.
- Quick diff gutter markers without Git, and alongside Git's in a repo.
- That the installed `.vsix` works with only the `argv.json` entry and no command-line flag.
- **Update now** end to end, once a real release exists: the terminal, the prompts, and the Reload Window message. Shell integration must be on for an early failure (for example a failed download) to be reported; otherwise the extension waits until the terminal closes or 30 minutes pass.

## Keybindings

The plan's original keys shadowed VS Code defaults in a reviewed file (Cmd+Shift+N was New Window, Cmd+Shift+Enter was Insert Line Above), so the defaults were changed. Checked against VS Code 1.151's default keybindings on macOS; the Windows and Linux defaults could not be checked from this machine.

Ours apply only with `editorTextFocus && claudeReview.fileHasHunks`. Users can rebind them in Keyboard Shortcuts (search "Claude Review").

| Action | Mac | Windows and Linux | Default it shadows in a reviewed file (macOS) |
| --- | --- | --- | --- |
| Keep change | Option+Cmd+Y | Alt+Y | chat edits Accept All (only while Copilot has pending edits in that editor) |
| Undo change | Option+Cmd+N | Alt+N | none |
| Next / previous change | Alt+F5 / Shift+Alt+F5 | same | quick diff next/previous change (Git) |
| Next / previous file | Alt+F6 / Shift+Alt+F6 | same | accessible view hint (only in the accessible view) |
| Keep all in file | Shift+Option+Cmd+Y | Shift+Alt+Y | none |
| Undo all in file | Shift+Option+Cmd+N | Shift+Alt+N | none |

Option on its own types characters on a Mac, and Ctrl+Alt is AltGr on many Windows keyboard layouts, which is why those combinations were avoided.
