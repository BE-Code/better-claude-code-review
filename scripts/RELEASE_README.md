# Claude Edit Review

Shows every edit Claude Code makes as inline changes in VS Code. You keep or undo each change, or a whole file at once. Git is not involved.

Tested with VS Code 1.151.0 on macOS (arm64). The extension uses VS Code proposed APIs, so a VS Code update can break parts of it. When that happens it falls back to stable features and keeps working.

## Install

1. Quit VS Code fully (every window).
2. In this folder, run:

   ```sh
   node install.js
   ```

   Options: `--insiders` for VS Code Insiders, `--dry-run` to print the changes without making them, `--yes` to skip questions.

3. Start VS Code, then run **Claude Review: Show Diagnostics** from the Command Palette. It should say `Proposed APIs enabled: true`.

The installer:

- copies `hook.js` to `~/.claude-review/bin/` and creates `~/.claude-review/store/`
- installs the extension with `code --install-extension`
- adds the extension to `enable-proposed-api` in `~/.vscode/argv.json`
- adds two hooks to `~/.claude/settings.json`, so they apply in every project
- backs up each file it edits as `argv.json.bak` and `settings.json.bak`

Running it twice is safe.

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

### Keys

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

### Settings

- `claudeReview.useInsets` (on): show removed lines inline. Needs a window reload.
- `claudeReview.useQuickDiff` (off): also show the review in the gutter's quick diff.
- `claudeReview.saveBeforeClaudeEdits` (off): save a file with unsaved changes when Claude is about to edit it.

To change the highlight colours, set `claudeReview.addedLineBackground` and `claudeReview.removedLineBackground` under `workbench.colorCustomizations` in your settings. Use a colour with some transparency, such as `#2ea04340`, so the selection still shows through.

## Limits

- Only Claude's Edit and Write tools are captured. Changes Claude makes through Bash (`sed`, `mv` and so on) are not.
- Notebooks, binary files and files over 2 MB are skipped.
- Only files inside the open workspace folders are shown.
- Remote, WSL and dev container setups are not supported.
- If a file has unsaved changes when Claude edits it, VS Code cannot reload it. You get a warning with a Compare button.
- Undo saves the file without formatting when it is in the active editor. An Undo for a file in a background tab (from the review list or Undo All Files) leaves it unsaved.

## Uninstall

Quit VS Code, then run:

```sh
node uninstall.js
```

It removes the hooks, the `argv.json` entry and the extension, then asks before deleting `~/.claude-review/`, which may hold reviews you have not finished.
