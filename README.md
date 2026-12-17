# Claude Edit Review (development)

A VS Code extension that shows every edit Claude Code makes as inline changes. You keep or undo them per change or per file, without Git. It is installed by hand from a `.vsix` and uses VS Code proposed APIs, enabled through `argv.json`. It is not published to the Marketplace.

User-facing install and usage notes are in [scripts/RELEASE_README.md](scripts/RELEASE_README.md), which ships next to the `.vsix`.

**Tested engine:** VS Code 1.151.0 Stable, macOS arm64 (2026-12-16). Proposed API types in `src/proposed/types/` were downloaded for that tag with `npx @vscode/dts dev 1.151.0`.

## How it works

There is no daemon. Claude Code runs `hook.js` before and after each Edit or Write. The hook snapshots the file the first time Claude touches it and writes small event files into `~/.claude-review/store/`. The extension watches that folder, and polls it every 2 seconds as a backup.

```
Claude Code ──PreToolUse──▶ hook.js pre ──▶ store/baselines/<key>.json (first edit only)
            │                               store/events/<ts>-<key>-pre.json
            ├─ writes the file
            └─PostToolUse─▶ hook.js post ─▶ store/events/<ts>-<key>-post.json (with content hash)

VS Code extension: reads events, recomputes hunks (baseline vs current), draws them, applies Keep/Undo.
```

| Path | What it is |
| --- | --- |
| `hook/hook.js` | The hook. Node standard library only, always exits 0 with no output, writes atomically. |
| `src/model/` | Pure TypeScript review model, no `vscode` import. Holds baseline and current text and recomputes hunks. |
| `src/store/` | Reads and writes the store. Mirrors the hook's layout and key function. |
| `src/controller/` | Tracks files, processes events, decides whose change each document edit is, and carries out Keep and Undo. |
| `src/ui/` | Decorations, status bar, review list, commands, and the stable fallbacks (CodeLens, deleted-lines marker). |
| `src/proposed/` | The only code that touches proposed APIs: capability probe, insets (toolbar and removed lines above each change), quick diff, type files. |
| `scripts/` | Installer, uninstaller (bundled to single files), packaging. |
| `test/` | Unit tests (vitest) and integration tests that run inside VS Code. |

### Whose change is it?

Claude only writes to disk, so its edits reach an open document as a reload (or a Revert), after which the document has no unsaved changes. Typing always leaves the document dirty. So a document change is treated as **Claude's** (it changes only the current text, so it shows up for review) when the document is not dirty after the change and:

- a pre event for the file has no post yet (expires after 60 s), or
- the document text matches the file content after one of Claude's recent edits. Each post event carries `contentHashNormalized`, a SHA-256 of the content with every line ending as `\n` (VS Code normalises mixed line endings on load). The last 50 per file are remembered.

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

## Develop

```sh
npm install
npm run build        # bundle to dist/
npm test             # unit tests: model, hook, installer JSON editing
npm run typecheck
node test/integration/run.mjs            # integration tests in VS Code, with and without proposed APIs
node test/integration/run.mjs stable     # one mode only
npm run package      # typecheck, test, bundle, then release/ with the .vsix, installer, hook and README
```

Press F5 and choose **Run Extension**. `.vscode/launch.json` passes `--enable-proposed-api=be-code.claude-edit-review`; without it, proposed APIs stay blocked even under F5. **Run Extension (no proposed APIs)** exercises the fallbacks.

The integration tests launch the installed VS Code (or `VSCODE_PATH`) with a throwaway profile, workspace and store (`CLAUDE_REVIEW_HOME`). They simulate Claude by calling the real hook around disk writes, then drive the extension's commands and VS Code's Undo.

A Marketplace build would remove `enabledApiProposals` from `package.json` and the `src/proposed/` folder. The fallbacks then take over.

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
