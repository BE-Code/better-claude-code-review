# Better Claude Code Review

**Cursor-style review for Claude Code in VS Code.**

Every edit Claude makes shows up right in your editor, with Keep and Undo buttons on each change.

<!--
  Demo goes here. Use a GIF or PNG with a full https URL (not an SVG, and not a
  relative path): this page is also shown inside VS Code. For example:
  ![Reviewing Claude's changes in VS Code](https://raw.githubusercontent.com/BE-Code/Better-Claude-Code-Review/main/media/demo.gif)
-->

## What you get

- **Iterate while you review.** Tweak the new code yourself or ask Claude for another pass. Anything you haven't kept or undone yet stays marked for review.
- **See it working before you approve.** Claude finishes without stopping for each edit, so you can run your app first and then decide which changes stay.
- **Keep the good, undo the rest.** Decide per change, per file, or all at once.
- **Pick up where you left off.** Unfinished reviews are still there after you restart VS Code.
- **Catches terminal changes too.** In a Git repository, files changed by Claude's terminal commands (scripts, formatters, `sed`) show up for review.

## Install

On macOS or Linux, run this in a terminal:

```sh
curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/latest/download/install.sh | bash
```

Then quit VS Code completely and open it again. That's it.

You need Node.js 18 or later and VS Code's `code` command. If `code` is missing, open the Command Palette in VS Code and run **Shell Command: Install 'code' command in PATH**.

On Windows, follow the [manual install steps](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/guide.md#windows-and-manual-install).

## How it works

1. **Claude edits your files.** Use Claude Code as usual, in the terminal or its VS Code extension. Switch it to **Accept edits** mode so you only review once.
2. **Changes light up.** Added lines are green, and removed lines appear in red above them.
3. **You decide.** Click **Keep** or **Undo** on a change, or use the bar at the bottom right for the whole file. The status bar shows how much is left.

<!--
  Hidden until Edit > Undo works better:
  Changed your mind? **Edit > Undo** brings back a change you undid.
-->

## Shortcuts

| Action | Mac | Windows and Linux |
| --- | --- | --- |
| Keep change | Option+Cmd+Y | Alt+Y |
| Undo change | Option+Cmd+N | Alt+N |
| Next change | Alt+F5 | Alt+F5 |
| Next file | Alt+F6 | Alt+F6 |

In VS Code's menus and Command Palette, look for **Claude Review**. See [all shortcuts](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/guide.md#keys) and [settings](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/guide.md#settings).

## Good to know

- **What it changes on your computer:** the installer adds hooks to your Claude Code settings and one entry to VS Code's `argv.json`, and backs up both files first. [Full list](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/guide.md#what-the-installer-changes)
- **Your Git repository is safe.** It never touches your staging area, stash or branches.
- **Why it isn't on the Marketplace:** the inline toolbar uses VS Code preview features that the Marketplace doesn't allow. If a VS Code update breaks them, the extension falls back to simpler buttons.
- **Tested on macOS.** Remote, WSL and dev container setups aren't supported. [All limits](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/guide.md#limits)

## Updates and uninstall

The extension tells you when a new version is out. Click **Update now** to install it.

To uninstall, quit VS Code and run:

```sh
node ~/.claude-review/bin/uninstall.js
```

## Support

Free and open source. Found a bug or have an idea? [Open an issue](https://github.com/BE-Code/Better-Claude-Code-Review/issues).

[User guide](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/guide.md) · [Development](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/docs/development.md) · [MIT license](https://github.com/BE-Code/Better-Claude-Code-Review/blob/main/LICENSE)

Not affiliated with Anthropic or Cursor.
