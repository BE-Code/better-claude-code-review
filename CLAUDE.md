# Notes for agents working on this repo

Read docs/development.md first: it has the architecture, the attribution rules ("Whose change is it?"), deviations from the build plan, and the "things to verify by eye" list. docs/releasing.md covers publishing, `install.sh` and update checks. This file only holds the traps that are not obvious from the code.

## Checks before you call a change done

```sh
npm run typecheck && npm test           # unit tests: model, fuzz, hook, installer
node test/integration/run.mjs           # runs inside the installed VS Code, both modes (proposed and stable)
npm run package                         # release/ with .vsix, installer, hook, README, LICENSE, install.sh, bundle .tar.gz
```

Run the integration suite for any change in `src/controller/` or `src/ui/`. Unit tests do not catch VS Code timing and event-order problems; most real bugs so far were found there. It takes about 2 minutes. Add an integration test for every controller bug you fix (see the "review finding" tests in `test/integration/suite.cjs`).

## Do not touch the user's real setup

- Never run the installer, uninstaller or hook against the real home folder. The Bash path of the hook runs Git: point it only at temp repositories, and keep the `.git` byte-for-byte checks in `test/hookBash.test.ts` passing (the hook must never write the user's repository). Set `CLAUDE_REVIEW_HOME` (store) and `CLAUDE_REVIEW_INSTALL_HOME` (installer paths) to a temp folder. A VS Code launched without `CLAUDE_REVIEW_HOME` creates `~/.claude-review/` for real.
- Do not edit the user's `argv.json` or `~/.claude/settings.json` unless they ask.
- Never run `install.sh` for real either. `test/installSh.test.ts` shows how: `CLAUDE_REVIEW_INSTALL_HOME`, a fake `code` first on `PATH`, and `file://` URLs in `CLAUDE_REVIEW_API_URL` and `CLAUDE_REVIEW_DOWNLOAD_URL`.

## Must stay in sync

- `keyForPath`, `realPath` (dangling symlinks, Windows drive-letter case), `readReviewable` and `reviewableText` (2 MB limit, NUL check, fatal UTF-8, BOM dropped) exist in both `hook/hook.js` and `src/store/store.ts`. A mismatch silently splits one file into two reviews.
- Event kinds and file names (`<ts>-<key>-pre|post.json`, `<ts>-<id>-bash-pre|bash-post|bash-too-many.json`) and `config.json` (`{ bash: { enabled, maxFiles } }`) are written by the hook or the extension and read by the other.
- `contentHashNormalized` (hook) must equal `normalizedHash` (store.ts): SHA-256 with every line ending as `\n`.
- The repository `BE-Code/Better-Claude-Code-Review` is named in `install.sh`, `src/update/updateChecker.ts` (`REPO`), `package.json`, README.md and docs/.
- The release bundle `claude-review-<version>.tar.gz`, holding a `claude-review-<version>/` folder, is made by `scripts/package.mjs`, uploaded by `.github/workflows/release.yml` and downloaded by `install.sh`.
- The tag rule `vMAJOR.MINOR.PATCH[-pre]` is in `install.sh` and `TAG_RE` (`updateChecker.ts`); the tag goes into a shell command, so keep both strict.
- The update result file (`--result-file`, `CLAUDE_REVIEW_UPDATE_RESULT`): `{ ok, version, argvChanged, restartNeeded, error }`, written by `install.js` (or `install.sh` on an early failure) and read by `src/update/updates.ts`.
- Hook event timestamps are `performance.timeOrigin + performance.now()` in microseconds. An earlier `hrtime`-based version was not monotonic and sorted post before pre.

## VS Code behaviour the code relies on (1.151, checked in its source or by tests)

- **Closing a tab does not close the document.** `workspace.textDocuments` keeps it and `onDidCloseTextDocument` fires much later. Use `isInEditor` / `docInEditor` (tab groups) to ask "is the file open"; `findDocument` only says the model is alive. Such a document can lag behind the disk, so `track` and `syncAfterPost` read the disk for it, and `Tracked.detached` marks a model that does not mirror the document VS Code holds (resynced on that document's next change).
- **Claude's edits arrive as a reload, and a reloaded document is not dirty and equals the file on disk.** Typing makes it dirty, but the change event for the *first* edit of a clean document still reports `isDirty: false` (a second event with no changes then reports `true`). So attribution (`onDocumentChange`) also requires the change to look like a reload (`looksLikeReload`: the document equals the disk, or the disk differs from the model's text before the change). Do not go back to time windows, and do not rely on `isDirty` alone.
- **VS Code normalises mixed line endings on load,** so compare normalised hashes and call `adoptDocumentEol` wherever the model meets a document.
- **`TextDocument.save()` runs save participants** (format on save, trim whitespace). Undo uses `workbench.action.files.saveWithoutFormatting`, which only saves the active editor and takes no arguments.
- **Proposed APIs are checked inside each function,** not on property access. `probeCapabilities` makes a deliberately invalid call and reads the error text.
- **Insets:** the ext host passes `line + 1` as `afterLineNumber`, hence `INSET_LINE_OFFSET = -1`. Never dispose insets of hidden editors (VS Code already did; you get "Unknown inset").
- **The `editor/content` toolbar** passes the editor's model URI, which is a `claude-review-baseline:` URI on the left side of a diff editor. `resolveTarget` handles both.
- **`vscode.env.sessionId` is per window and per reload,** not per VS Code run. `process.ppid` is shared by every extension host of one run.

## Review model invariants (`src/model/`)

- No `vscode` import. Lines keep their terminators; a lone `\r` is a line break (matches VS Code).
- The model's current text must equal the document exactly. `scheduleRefresh` resyncs and logs "Model drifted" if not: treat that log line as a bug.
- VS Code Undo/Redo is mirrored through the model's history (`applyUndo`), not classified. Keep entries are never undone.
- The fuzz tests (`test/model.fuzz.test.ts`) found the end-of-file bugs. When changing `applyUserChanges`, run them with more seeds locally.

## Tooling traps

- `jsonc-parser` 3.3.1 corrupts text when removing the last array element or a property before a trailing comma. `scripts/lib.js` removes nodes by cutting `parseTree` ranges instead; keep it that way, and keep the round-trip tests in `test/installer.test.ts` passing.
- Scripts are bundled by esbuild with `mainFields: ['module', 'main']`, or jsonc-parser's UMD build fails at runtime ("Cannot find module './impl/format'").
- macOS `pgrep` skips its own ancestors, so `vscodeRunning` uses `ps -axo comm=`.
- Integration temp folders go through `fs.realpathSync` (macOS `/var` is a symlink to `/private/var`), or VS Code does not reload documents.
- README.md is also the extension's page in VS Code and ships in the release bundle, where there is no `docs/` beside it. Use full https URLs for links and images, and no SVG images (`vsce` rejects them).

## Style

- README.md is the product page: short, for users, no internals. User details go in docs/guide.md, contributor notes in docs/development.md, release notes for maintainers in docs/releasing.md.
- The product is called "Better Claude Code Review". Commands, settings, the status bar and messages use the short label "Claude Review". The extension ID (`be-code.claude-review`), `claudeReview.*`, `~/.claude-review/` and the `claude-review-X.Y.Z` file names must not change: installed copies depend on them.
- No em dashes in prose, comments or UI strings (organization rule).
- Keybindings must not shadow VS Code defaults. Check a dump of the default keybindings before adding one, and document it in docs/guide.md and docs/development.md (and README.md, if it is one of the main ones listed there).
