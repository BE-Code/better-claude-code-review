# User guide

Everything about installing, using and configuring Better Claude Code Review. For the short version, see the [README](../README.md).

Shows every edit Claude Code makes as inline changes in VS Code. You keep or undo each change, or a whole file at once. Git is not needed, except to capture changes from Claude's terminal commands (see [Terminal commands](#terminal-commands)), and your repository is never changed.

Tested with VS Code 1.151.0 on macOS (arm64). The extension uses VS Code proposed APIs, so a VS Code update can break parts of it. When that happens it falls back to stable features and keeps working.

## Install

On macOS or Linux, in a terminal:

```sh
curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/latest/download/install.sh | bash
```

It needs `curl`, `tar`, Node.js 18 or later, and VS Code's `code` command (Command Palette: **Shell Command: Install 'code' command in PATH**). Add options after `bash -s --`:

- a version, to install that one instead of the latest: `| bash -s -- v1.2.0`
- `--insiders` for VS Code Insiders, `--dry-run` to print the changes without making them, `--yes` to skip questions

At the end it says whether VS Code needs a full restart (quit every window, then open it again) or only a window reload. A first install needs the full restart. Then run **Claude Review: Show Diagnostics** from the Command Palette. It should say `Proposed APIs enabled: true`.

### Windows and manual install

On Windows, or without `curl`, download `claude-review-X.Y.Z.tar.gz` from the [releases page](https://github.com/BE-Code/Better-Claude-Code-Review/releases), unpack it, quit VS Code, and run `node install.js` in that folder (same options).

### What the installer changes

The installer:

- puts `hook.js` and `uninstall.js` in `~/.claude-review/bin/` (replacing what an earlier version put there) and creates `~/.claude-review/store/`
- installs the extension with `code --install-extension`
- makes `enable-proposed-api` in `~/.vscode/argv.json` list the extension once, keeping your other entries and comments
- adds three hooks to `~/.claude/settings.json` (before and after each file edit or terminal command, and after a command that fails), so they apply in every project. It finds its own entries by the path of `hook.js`, updates them, and leaves your other hooks alone.
- backs up each file it edits as `argv.json.bak` and `settings.json.bak`

Running it again is safe, and is also how you update.

## Updates

The extension checks GitHub for a newer release when VS Code starts and then every hour (one check an hour across all windows). When there is one, it asks once:

- **Update now** runs the install command for that version in a terminal, so you can see what it does, then offers to reload the window (or tells you to restart VS Code fully, if `argv.json` had to change).
- **Later** asks again in 24 hours.
- **Skip this version** stays quiet until a newer version comes out.

A failed check (offline, GitHub rate limit) is silent and tried again an hour later. Run **Claude Review: Check for Updates** to check at any time. To turn the automatic checks off, set `claudeReview.checkForUpdates` to false.

## Use

Work with Claude Code as usual. We recommend letting Claude Code apply edits without asking, so you review each change once, here.

When Claude edits a file in your open workspace:

- Added and changed lines turn green.
- Removed lines appear in red above the change, or as a marker with a hover if proposed APIs are off.
- A toolbar at the right above each change has previous and next change, a count such as `3 of 21`, **Undo** and **Keep**. If proposed APIs are off, a CodeLens line takes its place: `^ 3 of 21 v  Undo  Keep`. VS Code hides CodeLens when `editor.codeLens` is off.
- A bar in the bottom right of the editor has **Keep** and **Undo** for every change in the file, previous and next change, and previous and next file.
- While any file has changes to review, the bar also shows on every other file, with **Review Next File** and **Keep All Changes** (in all files).
- The status bar shows `Claude review: change 3 of 21 · file 1 of 2`. Click it to open the review list in the Explorer.

A file leaves the review list when nothing is left to review. Pending reviews survive a VS Code restart.

Undo puts the original lines back with a normal edit, so **Edit > Undo** brings the change back. Undo on a file Claude created deletes the file after asking.

### Terminal commands

Changes Claude makes through terminal commands (for example `sed`, formatters or scripts) are only captured when the project folder is a Git repository, and only for files not ignored by `.gitignore`. In other folders those changes are missed, but edits made with Claude's file editing tools are still reviewed. Capturing never changes your repository: not your staging area, stash, branches or files. Snapshots are kept in `~/.claude-review` and deleted after each command. To turn this off, or to change how many files one command may change before they are left out of the review, use the settings **Claude Review: Capture Bash Edits** and **Claude Review: Max Bash Files**.

A file a command deletes is listed as "deleted". Open it to see the old content as a diff. Undo writes the file back; **Edit > Undo** cannot take that back.

When a command changes more files than the limit, you get a warning and those files are not added to the review. Files that were already under review are still updated.

The `git` command must be on the `PATH` that Claude Code runs its hooks with. **Claude Review: Show Diagnostics** says whether each workspace folder is in a Git repository and lists the last few snapshots with their timings (from `~/.claude-review/hook.log`).

## Keys

These only apply while the cursor is in a file under review.

| Action | Mac | Windows and Linux |
| --- | --- | --- |
| Keep change at cursor | Option+Cmd+Y | Alt+Y |
| Undo change at cursor | Option+Cmd+N | Alt+N |
| Next / previous change | Alt+F5 / Shift+Alt+F5 | Alt+F5 / Shift+Alt+F5 |
| Next / previous file | Alt+F6 / Shift+Alt+F6 | Alt+F6 / Shift+Alt+F6 |
| Keep all in file | Shift+Option+Cmd+Y | Shift+Alt+Y |
| Undo all in file | Shift+Option+Cmd+N | Shift+Alt+N |

In a file under review, Alt+F5 replaces VS Code's next/previous change for Git. To change any of these, open **Keyboard Shortcuts** (Cmd+K Cmd+S, or Ctrl+K Ctrl+S) and search for "Claude Review".

## Settings

- `claudeReview.useInsets` (on): show removed lines inline. Needs a window reload.
- `claudeReview.useQuickDiff` (off): also show the review in the gutter's quick diff.
- `claudeReview.saveBeforeClaudeEdits` (off): save a file with unsaved changes when Claude is about to edit it.
- `claudeReview.captureBashEdits` (on): capture files changed by Claude's terminal commands. Applies to Claude Code in every project on this computer.
- `claudeReview.maxBashFiles` (100): when one command changes more files than this, they are not added to the review.
- `claudeReview.checkForUpdates` (on): check for a newer release on startup and every hour.

To change the highlight colours, set `claudeReview.addedLineBackground` and `claudeReview.removedLineBackground` under `workbench.colorCustomizations` in your settings. Use a colour with some transparency, such as `#2ea04340`, so the selection still shows through.

## Limits

- Changes from Claude's terminal commands are only captured in a Git repository, and not for files ignored by `.gitignore`, symlinks, submodules, or files with a Git filter (Git LFS, nbstripout, git-crypt). Git still runs those filters while taking a snapshot, so Git LFS may copy a changed LFS file into `.git/lfs/objects`.
- Changes outside the repository a command started in, and commands Claude runs in the background, are not captured. A command that hits its timeout is captured up to that point.
- Changes that only touch line endings are not seen when Git converts line endings (`core.autocrlf` or `text` attributes).
- Files marked with `git update-index --skip-worktree` or `--assume-unchanged` are not captured.
- A file a command stops ignoring (it changed `.gitignore`, or checked out another branch) is not captured. If the command also changes that file, it shows up as a new file, and Undo would delete it after asking.
- While one of Claude's commands runs (at most 11 minutes if it is interrupted with Esc or denied), any change on disk to a file under review in that repository, such as format on save, counts as Claude's. Keep it if it is yours.
- Notebooks, binary files and files over 2 MB are skipped.
- Only files inside the open workspace folders are shown.
- Remote, WSL and dev container setups are not supported.
- If a file has unsaved changes when Claude edits it, VS Code cannot reload it. You get a warning with a Compare button.
- Undo saves the file without formatting when it is in the active editor. An Undo for a file in a background tab (from the review list or Undo All Files) leaves it unsaved.

## Troubleshooting

Run **Claude Review: Show Diagnostics** from the Command Palette first. It shows whether the proposed APIs are enabled, whether each workspace folder is in a Git repository, and the last few snapshots of Claude's commands.

- **No toolbar above the changes, only a line of text:** diagnostics should say `Proposed APIs enabled: true`. If it says `false`, quit VS Code fully (every window) and open it again. A window reload is not enough after a first install.
- **Claude's edits do not show up:** start a new Claude Code session, since one that was open before the install may not use the hooks. Also check that the file is inside the folder open in VS Code.
- **Changes from a terminal command are missing:** see [Terminal commands](#terminal-commands) and [Limits](#limits).

## Uninstall

Quit VS Code, then run:

```sh
node ~/.claude-review/bin/uninstall.js
```

(or `node uninstall.js` in an unpacked release folder). It removes the hooks, the `argv.json` entry and the extension, then asks before deleting `~/.claude-review/`, which may hold reviews you have not finished.
