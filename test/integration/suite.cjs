// Runs inside the VS Code extension host. Simulates Claude Code by calling the
// real hook script around disk writes, then drives the extension's commands.
const vscode = require('vscode');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MODE = process.env.CR_MODE;
const HOME = process.env.CLAUDE_REVIEW_HOME;
const WS = fs.realpathSync.native(process.env.CR_WORKSPACE);
const hook = require(process.env.CR_HOOK);
const EXT_ID = 'be-code.claude-review';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function state(name) {
  const t = tracked(name);
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file(name));
  return JSON.stringify({
    disk: fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : null,
    doc: doc ? doc.getText() : null,
    dirty: doc?.isDirty,
    tracked: !!t,
    base: t?.model.baselineText(),
    cur: t?.model.currentText(),
    hunks: t?.model.exactHunks().length,
    pendingPre: t?.pendingPreAt,
  });
}
async function waitFor(what, cond, timeout = 8000, name) {
  const start = Date.now();
  for (;;) {
    let ok = false;
    try {
      ok = await cond();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for: ${what}${name ? ' ' + state(name) : ''}`);
    await sleep(50);
  }
}

const file = (name) => path.join(WS, name);
const lines = (...l) => l.map((x) => x + '\n').join('');

/** What Claude Code does for one Edit or Write call. */
function claudeEdit(name, content, tool = 'Edit') {
  const input = { session_id: 'it', cwd: WS, tool_name: tool, tool_input: { file_path: file(name) } };
  hook.handle('pre', input);
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), content);
  hook.handle('post', input);
}

let api;
const tracked = (name) => api.controller.allTracked().find((t) => t.path === file(name));
const inList = (name) => api.controller.reviewList().some((t) => t.path === file(name));
const hunkCount = (name) => tracked(name)?.model.exactHunks().length ?? 0;
const baselineFile = (name) => tracked(name) && api.controller.store.baselineFile(tracked(name).key);

async function open(name) {
  const doc = await vscode.workspace.openTextDocument(file(name));
  return vscode.window.showTextDocument(doc, { preview: false });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('activates and probes proposed APIs', async () => {
  const ext = vscode.extensions.getExtension(EXT_ID);
  api = await ext.activate();
  assert.strictEqual(api.caps.proposed, MODE === 'proposed', `caps: ${JSON.stringify(api.caps)}`);
  assert.strictEqual(api.caps.insets, MODE === 'proposed');
});

test('activation writes the hook config when it is missing', async () => {
  const config = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.deepStrictEqual(config, { bash: { enabled: true, maxFiles: 100 } });
});

test('loads a pending review left by an earlier session', async () => {
  await waitFor('seeded file in review list', () => inList('seeded.txt'));
  assert.strictEqual(hunkCount('seeded.txt'), 1);
  await vscode.commands.executeCommand('claudeReview.keepFile', vscode.Uri.file(file('seeded.txt')));
  assert.ok(!inList('seeded.txt'));
});

test('Claude edits an open file: hunks, toolbar or CodeLens, typing outside, Undo, VS Code undo, Keep All', async () => {
  const base = lines('l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8');
  fs.writeFileSync(file('a.txt'), base);
  const editor = await open('a.txt');
  const after = lines('l1', 'L2 changed', 'l3', 'l4', 'l5', 'l7', 'l8', 'l9 added');
  claudeEdit('a.txt', after);
  await waitFor('VS Code reloads a.txt', () => editor.document.getText() === after, 8000, 'a.txt');
  await waitFor('3 hunks for a.txt', () => hunkCount('a.txt') === 3, 8000, 'a.txt');
  const t = tracked('a.txt');
  assert.strictEqual(t.model.baselineText(), base);

  await sleep(300);
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', editor.document.uri);
  const ours = lenses.filter((l) => l.command && ['claudeReview.goToChange', 'claudeReview.rejectChange', 'claudeReview.acceptChange', ''].includes(l.command.command));
  if (MODE === 'stable') {
    // CodeLens: 5 per hunk, with a live count.
    assert.strictEqual(ours.length, 15, `lenses: ${ours.map((l) => l.command.title).join(', ')}`);
    assert.deepStrictEqual(
      ours.slice(0, 5).map((l) => l.command.title),
      ['$(chevron-up)', '1 of 3', '$(chevron-down)', 'Undo', 'Keep'],
    );
    // The deletion-only hunk (l6 removed) anchors on the line where l6 used to be: "l7", line 5.
    assert.strictEqual(ours[5].range.start.line, 5);
  } else {
    // The inset toolbar replaces the CodeLens: one inset per hunk, a toolbar
    // row plus the removed lines, sitting below line `line` (above the hunk).
    assert.strictEqual(ours.length, 0, `lenses: ${ours.map((l) => l.command.title).join(', ')}`);
    await waitFor('3 insets', () => api.insets.describe(editor).length === 3, 8000, 'a.txt');
    assert.deepStrictEqual(
      api.insets.describe(editor).map((i) => [i.line, i.height, i.removed, `${i.pos.index + 1} of ${i.pos.total}`]),
      [
        [0, 2, 1, '1 of 3'], // L2 changed: toolbar + "l2"
        [4, 2, 1, '2 of 3'], // l6 removed, above "l7" (line 5)
        [6, 1, 0, '3 of 3'], // l9 added: toolbar only
      ],
    );
  }

  // Typing outside every hunk does not create a hunk; the baseline follows.
  await editor.edit((eb) => eb.insert(new vscode.Position(0, 0), 'top '));
  await sleep(300);
  assert.strictEqual(hunkCount('a.txt'), 3);
  assert.ok(t.model.baselineText().startsWith('top l1\n'));

  // Typing inside a hunk keeps it highlighted, baseline unchanged there.
  await editor.edit((eb) => eb.insert(new vscode.Position(1, 2), '!!'));
  await sleep(300);
  assert.strictEqual(hunkCount('a.txt'), 3);
  assert.ok(t.model.exactHunks()[0].added[0].startsWith('L2!!'));

  // Undo the first hunk through the CodeLens command.
  const loc = { curStart: t.model.exactHunks()[0].curStart, baseStart: t.model.exactHunks()[0].baseStart };
  await vscode.commands.executeCommand('claudeReview.rejectChange', editor.document.uri.toString(), loc);
  await waitFor('hunk undone', () => hunkCount('a.txt') === 2);
  assert.strictEqual(editor.document.lineAt(1).text, 'l2');

  // VS Code's own Undo brings the rejected hunk back.
  await vscode.window.showTextDocument(editor.document);
  await vscode.commands.executeCommand('undo');
  await waitFor('undo restores the hunk', () => hunkCount('a.txt') === 3);
  assert.strictEqual(editor.document.lineAt(1).text, 'L2!! changed');

  // Keep the deletion at the cursor via the keyboard command.
  const del = t.model.exactHunks()[1];
  assert.strictEqual(del.added.length, 0);
  editor.selection = new vscode.Selection(del.curStart, 0, del.curStart, 0);
  await vscode.commands.executeCommand('claudeReview.acceptChange');
  assert.strictEqual(hunkCount('a.txt'), 2);

  // Baseline is written back to the store.
  await sleep(500);
  const stored = JSON.parse(fs.readFileSync(baselineFile('a.txt'), 'utf8'));
  assert.strictEqual(stored.content, t.model.baselineText());
  assert.ok(!stored.content.includes('l6'));

  const storePath = baselineFile('a.txt');
  await vscode.commands.executeCommand('claudeReview.keepFile');
  assert.ok(!inList('a.txt'));
  // While the document is open the (now matching) baseline is kept, so Undo
  // could still bring changes back; closing the document deletes it.
  await waitFor('kept baseline written', () => JSON.parse(fs.readFileSync(storePath, 'utf8')).content === editor.document.getText());
  await editor.document.save();
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await waitFor('baseline deleted after the document closes', () => !fs.existsSync(storePath), 60000);
});

test('inset toolbar: next, Keep and Undo; the count follows', async () => {
  if (MODE !== 'proposed') return;
  fs.writeFileSync(file('tb.txt'), lines('1', '2', '3', '4', '5', '6'));
  const editor = await open('tb.txt');
  claudeEdit('tb.txt', lines('1', 'TWO', '3', '4', 'FIVE', '6'));
  await waitFor('2 hunks', () => hunkCount('tb.txt') === 2, 8000, 'tb.txt');
  const positions = () => api.insets.describe(editor).map((i) => `${i.pos.index + 1} of ${i.pos.total}`);
  await waitFor('2 toolbars', () => positions().join() === '1 of 2,2 of 2', 8000, 'tb.txt');

  // Next from the first change moves the cursor to the second.
  await api.insets.click(editor, 0, 'next');
  assert.strictEqual(editor.selection.active.line, 4);
  assert.strictEqual(vscode.window.activeTextEditor, editor, 'focus is back in the editor');

  // Keep the second change: one toolbar left, its count updated.
  await api.insets.click(editor, 1, 'keep');
  assert.strictEqual(hunkCount('tb.txt'), 1);
  await waitFor('count updated', () => positions().join() === '1 of 1', 8000, 'tb.txt');

  // Undo the first change: the line comes back and the toolbar goes.
  await api.insets.click(editor, 0, 'undo');
  await waitFor('undone', () => hunkCount('tb.txt') === 0, 8000, 'tb.txt');
  assert.strictEqual(editor.document.lineAt(1).text, '2');
  await waitFor('no toolbars', () => api.insets.describe(editor).length === 0, 8000, 'tb.txt');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('inset toolbar: buttons follow the right edge of the visible area', async () => {
  if (MODE !== 'proposed') return;
  const layoutOf = (editor) => api.insets.describe(editor)[0]?.layout;

  // Short lines: the inset is exactly as wide as the visible area.
  fs.writeFileSync(file('narrow.txt'), lines('a', 'b', 'c'));
  let editor = await open('narrow.txt');
  claudeEdit('narrow.txt', lines('a', 'B', 'c'));
  await waitFor('narrow layout measured', () => layoutOf(editor), 8000, 'narrow.txt');
  let l = layoutOf(editor);
  assert.ok(Math.abs(l.right - l.width) <= 1, `narrow: ${JSON.stringify(l)}`);
  await vscode.commands.executeCommand('claudeReview.keepFile');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  // A long line makes the inset wider than the window: the buttons move to
  // the visible edge, and follow it when the editor scrolls sideways.
  fs.writeFileSync(file('wide.txt'), lines('a', 'b', 'x'.repeat(3000)));
  editor = await open('wide.txt');
  claudeEdit('wide.txt', lines('A', 'b', 'x'.repeat(3000)));
  // VS Code widens the view zones once it has measured the long line.
  await waitFor('wide layout measured', () => layoutOf(editor)?.width > 5000, 8000, 'wide.txt').catch((e) => {
    throw new Error(`${e.message} layout=${JSON.stringify(layoutOf(editor))}`);
  });
  l = layoutOf(editor);
  assert.ok(l.right > 100 && l.right < 4000, `edge is inside the window: ${JSON.stringify(l)}`);
  const before = l.right;
  editor.revealRange(new vscode.Range(2, 1500, 2, 1500), vscode.TextEditorRevealType.InCenter);
  await waitFor('edge follows the scroll', () => layoutOf(editor).right > before + 1000, 8000, 'wide.txt');
  await vscode.commands.executeCommand('claudeReview.keepFile');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('Claude edits a file that is not open; Undo All restores it on disk', async () => {
  const base = lines('one', 'two', 'three');
  fs.writeFileSync(file('b.txt'), base);
  claudeEdit('b.txt', lines('one', 'TWO', 'three', 'four'));
  await waitFor('b.txt in review list', () => inList('b.txt'));
  assert.strictEqual(hunkCount('b.txt'), 2);
  const storePath = baselineFile('b.txt');
  await vscode.commands.executeCommand('claudeReview.undoFile', vscode.Uri.file(file('b.txt')));
  await waitFor('b.txt restored on disk', () => fs.readFileSync(file('b.txt'), 'utf8') === base);
  await waitFor('b.txt leaves the list', () => !inList('b.txt'));
  if (fs.existsSync(storePath)) {
    assert.strictEqual(JSON.parse(fs.readFileSync(storePath, 'utf8')).content, base, 'a kept baseline matches the file');
  }
});

test('Claude creates a new file: one hunk; Keep drops the baseline', async () => {
  claudeEdit('sub/new.txt', lines('hello', 'world'), 'Write');
  await waitFor('new file in list', () => inList('sub/new.txt'));
  const t = tracked('sub/new.txt');
  assert.strictEqual(t.record.existed, false);
  assert.strictEqual(hunkCount('sub/new.txt'), 1);
  await vscode.commands.executeCommand('claudeReview.acceptChange', vscode.Uri.file(file('sub/new.txt')).toString(), { curStart: 0, baseStart: 0 });
  assert.ok(!inList('sub/new.txt'));
});

test('Claude edits again after a partial review: changes join, baseline kept', async () => {
  const base = lines('1', '2', '3', '4', '5');
  fs.writeFileSync(file('d.txt'), base);
  const editor = await open('d.txt');
  const first = lines('ONE', '2', 'THREE', '4', '5');
  claudeEdit('d.txt', first);
  await waitFor('first edit', () => hunkCount('d.txt') === 2 && editor.document.getText() === first, 8000, 'd.txt');
  api.controller.accept(tracked('d.txt'), 0);
  const second = lines('ONE', '2', 'THREE', '4', 'FIVE');
  claudeEdit('d.txt', second);
  await waitFor('second edit', () => editor.document.getText() === second && hunkCount('d.txt') === 2, 8000, 'd.txt');
  const t = tracked('d.txt');
  assert.strictEqual(t.model.baselineText(), lines('ONE', '2', '3', '4', '5'));
});

test('navigation commands move between hunks and files', async () => {
  fs.writeFileSync(file('e.txt'), lines('a', 'b', 'c', 'd', 'e', 'f'));
  fs.writeFileSync(file('f.txt'), lines('x'));
  const editor = await open('e.txt');
  claudeEdit('e.txt', lines('A', 'b', 'c', 'd', 'E', 'f'));
  claudeEdit('f.txt', lines('X'));
  await waitFor('two files pending', () => hunkCount('e.txt') === 2 && inList('f.txt') && editor.document.getText().startsWith('A'), 8000, 'e.txt');
  editor.selection = new vscode.Selection(2, 0, 2, 0);
  await vscode.commands.executeCommand('claudeReview.nextChange');
  assert.strictEqual(editor.selection.active.line, 4);
  await vscode.commands.executeCommand('claudeReview.nextChange');
  assert.strictEqual(editor.selection.active.line, 0, 'wraps to the first hunk');
  await vscode.commands.executeCommand('claudeReview.prevChange');
  assert.strictEqual(editor.selection.active.line, 4, 'wraps to the last hunk');
  const list = api.controller.reviewList().map((t) => path.basename(t.path));
  await vscode.commands.executeCommand('claudeReview.nextFile');
  const next = list[(list.indexOf('e.txt') + 1) % list.length];
  await waitFor('next file opened', () => path.basename(vscode.window.activeTextEditor.document.uri.fsPath) === next);
  await vscode.commands.executeCommand('claudeReview.showDiagnostics');
  await vscode.commands.executeCommand('claudeReview.openDiff', vscode.Uri.file(file('e.txt')));
  await waitFor('diff editor open', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  const baseDoc = await vscode.workspace.openTextDocument(tab.original);
  assert.strictEqual(baseDoc.getText(), lines('a', 'b', 'c', 'd', 'e', 'f'));
});

test('user edits while Claude is not editing count as the user\'s, even right after a save', async () => {
  fs.writeFileSync(file('g.txt'), lines('a', 'b', 'c'));
  const editor = await open('g.txt');
  claudeEdit('g.txt', lines('a', 'B', 'c'));
  await waitFor('g edit', () => hunkCount('g.txt') === 1 && editor.document.getText() === lines('a', 'B', 'c'), 8000, 'g.txt');
  await editor.edit((eb) => eb.insert(new vscode.Position(2, 1), 'zz'));
  await editor.document.save();
  await sleep(300);
  assert.strictEqual(hunkCount('g.txt'), 1);
  assert.strictEqual(tracked('g.txt').model.baselineText(), lines('a', 'b', 'czz'));
});

test('review finding: the first keystroke in a clean document while Claude\'s edit is pending is the user\'s', async () => {
  // VS Code's change event for the first edit of a clean document says it is
  // not dirty; only a second, empty event says it is.
  fs.writeFileSync(file('k.txt'), lines('a', 'b', 'c'));
  const editor = await open('k.txt');
  claudeEdit('k.txt', lines('A', 'b', 'c'));
  await waitFor('k edit', () => hunkCount('k.txt') === 1 && editor.document.getText() === lines('A', 'b', 'c'), 8000, 'k.txt');
  // Claude is about to edit again (a pre event with no post yet).
  hook.handle('pre', { session_id: 'it', cwd: WS, tool_name: 'Edit', tool_input: { file_path: file('k.txt') } });
  await waitFor('pre seen', () => tracked('k.txt').pendingPreAt !== undefined, 8000, 'k.txt');
  await editor.edit((eb) => eb.insert(new vscode.Position(2, 0), 'mine '));
  await sleep(300);
  assert.strictEqual(hunkCount('k.txt'), 1, state('k.txt'));
  assert.strictEqual(tracked('k.txt').model.baselineText(), lines('a', 'b', 'mine c'));
  hook.handle('post', { session_id: 'it', cwd: WS, tool_name: 'Edit', tool_input: { file_path: file('k.txt') } });
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await vscode.commands.executeCommand('claudeReview.keepFile', editor.document.uri);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('review finding: Ctrl+Z after undoing the only change brings the review back', async () => {
  fs.writeFileSync(file('h.txt'), lines('a', 'b', 'c'));
  const editor = await open('h.txt');
  claudeEdit('h.txt', lines('a', 'B', 'c'));
  await waitFor('h edit', () => hunkCount('h.txt') === 1 && editor.document.getText() === lines('a', 'B', 'c'), 8000, 'h.txt');
  await vscode.commands.executeCommand('claudeReview.undoFile');
  await waitFor('h resolved', () => !inList('h.txt') && editor.document.getText() === lines('a', 'b', 'c'), 8000, 'h.txt');
  await vscode.window.showTextDocument(editor.document);
  await vscode.commands.executeCommand('undo');
  await waitFor('review is back after Ctrl+Z', () => inList('h.txt') && hunkCount('h.txt') === 1, 8000, 'h.txt');
  assert.strictEqual(tracked('h.txt').model.baselineText(), lines('a', 'b', 'c'));
});

test('review finding: typing then deleting it right after Claude\'s edit adds nothing', async () => {
  fs.writeFileSync(file('i.txt'), lines('a', 'b', 'c', 'd'));
  const editor = await open('i.txt');
  claudeEdit('i.txt', lines('a', 'B', 'c', 'd'));
  await waitFor('i edit', () => hunkCount('i.txt') === 1 && editor.document.getText() === lines('a', 'B', 'c', 'd'), 8000, 'i.txt');
  await editor.edit((eb) => eb.insert(new vscode.Position(3, 1), 'x'));
  await sleep(150);
  await editor.edit((eb) => eb.delete(new vscode.Range(3, 1, 3, 2)));
  await sleep(300);
  assert.strictEqual(hunkCount('i.txt'), 1, state('i.txt'));
  assert.strictEqual(tracked('i.txt').model.baselineText(), lines('a', 'b', 'c', 'd'));
});

test('review finding: Undo then Redo of Claude\'s edit shows it again', async () => {
  fs.writeFileSync(file('j.txt'), lines('1', '2', '3', '4', '5', '6'));
  const editor = await open('j.txt');
  const first = lines('ONE', '2', '3', '4', '5', '6');
  const second = lines('ONE', '2', '3', '4', '5', 'SIX');
  claudeEdit('j.txt', first);
  await waitFor('j edit 1', () => editor.document.getText() === first && hunkCount('j.txt') === 1, 8000, 'j.txt');
  await sleep(100);
  claudeEdit('j.txt', second);
  await waitFor('j edit 2', () => editor.document.getText() === second && hunkCount('j.txt') === 2, 8000, 'j.txt');
  await vscode.window.showTextDocument(editor.document);
  await vscode.commands.executeCommand('undo');
  await waitFor('undo of edit 2', () => editor.document.getText() === first, 8000, 'j.txt');
  await sleep(300);
  assert.strictEqual(hunkCount('j.txt'), 1, state('j.txt'));
  await vscode.commands.executeCommand('redo');
  await waitFor('redo of edit 2', () => editor.document.getText() === second, 8000, 'j.txt');
  await sleep(300);
  assert.strictEqual(hunkCount('j.txt'), 2, state('j.txt'));
  assert.strictEqual(tracked('j.txt').model.baselineText(), lines('1', '2', '3', '4', '5', '6'));
});

test('review finding: changing the language of an unsaved file keeps the user\'s typing as the user\'s', async () => {
  fs.writeFileSync(file('k.txt'), lines('a', 'b', 'c', 'd'));
  const editor = await open('k.txt');
  claudeEdit('k.txt', lines('A', 'b', 'c', 'd'));
  await waitFor('k edit', () => hunkCount('k.txt') === 1 && editor.document.getText().startsWith('A'), 8000, 'k.txt');
  await editor.edit((eb) => eb.insert(new vscode.Position(3, 1), ' // mine'));
  await sleep(300);
  const doc = await vscode.languages.setTextDocumentLanguage(editor.document, 'javascript');
  await sleep(1000);
  assert.ok(doc.isDirty);
  assert.strictEqual(hunkCount('k.txt'), 1, state('k.txt'));
  assert.strictEqual(tracked('k.txt').model.baselineText(), lines('a', 'b', 'c', 'd // mine'));
});

test('review finding: an empty file Claude creates is reviewed until kept', async () => {
  claudeEdit('empty/__init__.py', '', 'Write');
  await waitFor('empty new file listed', () => inList('empty/__init__.py'), 8000, 'empty/__init__.py');
  assert.strictEqual(hunkCount('empty/__init__.py'), 0);
  await vscode.commands.executeCommand('claudeReview.keepFile', vscode.Uri.file(file('empty/__init__.py')));
  await waitFor('empty file reviewed', () => !inList('empty/__init__.py') && !tracked('empty/__init__.py'));
  assert.ok(fs.existsSync(file('empty/__init__.py')));
});

test('review finding: Undo on a file that is not open keeps its BOM and permissions', async () => {
  const base = '﻿' + lines('#!/bin/sh', 'echo one', 'echo two');
  fs.writeFileSync(file('run.sh'), base);
  fs.chmodSync(file('run.sh'), 0o755);
  claudeEdit('run.sh', '﻿' + lines('#!/bin/sh', 'echo ONE', 'echo two'));
  await waitFor('run.sh listed', () => inList('run.sh') && hunkCount('run.sh') === 1, 8000, 'run.sh');
  await vscode.commands.executeCommand('claudeReview.undoFile', vscode.Uri.file(file('run.sh')));
  await waitFor('run.sh restored', () => fs.readFileSync(file('run.sh'), 'utf8') === base, 8000, 'run.sh');
  assert.strictEqual(fs.statSync(file('run.sh')).mode & 0o777, 0o755);
  assert.ok(!vscode.workspace.textDocuments.some((d) => d.uri.fsPath === file('run.sh')), 'not opened');
  await waitFor('run.sh dropped', () => !tracked('run.sh'));
});

test('review finding: Undo saves without running save participants', async () => {
  const cfg = vscode.workspace.getConfiguration('files');
  await cfg.update('trimTrailingWhitespace', true, vscode.ConfigurationTarget.Global);
  try {
    const base = lines('keep   ', 'b', 'c  ');
    fs.writeFileSync(file('ws.txt'), base);
    const editor = await open('ws.txt');
    claudeEdit('ws.txt', lines('keep   ', 'B', 'c  '));
    await waitFor('ws edit', () => hunkCount('ws.txt') === 1 && editor.document.lineAt(1).text === 'B', 8000, 'ws.txt');
    await vscode.commands.executeCommand('claudeReview.undoFile');
    await waitFor('ws saved', () => !editor.document.isDirty && editor.document.getText() === base, 8000, 'ws.txt');
    assert.strictEqual(fs.readFileSync(file('ws.txt'), 'utf8'), base, 'trailing spaces kept on disk');
    assert.ok(!inList('ws.txt'));
  } finally {
    await cfg.update('trimTrailingWhitespace', undefined, vscode.ConfigurationTarget.Global);
  }
});

test('review finding: a stale CodeLens locator after an Undo acts on its own hunk', async () => {
  fs.writeFileSync(file('loc.txt'), lines('1', '2', '3', '4', '5', '6', '7', '8', '9'));
  const editor = await open('loc.txt');
  // A: delete 3 and 4. C: change 6. B: change 8.
  claudeEdit('loc.txt', lines('1', '2', '5', 'SIX', '7', 'EIGHT', '9'));
  await waitFor('loc edit', () => hunkCount('loc.txt') === 3, 8000, 'loc.txt');
  const t = tracked('loc.txt');
  const [a, , b] = t.model.exactHunks();
  const { ReviewController } = { ReviewController: api.controller.constructor };
  const staleB = ReviewController.locator(b);
  await vscode.commands.executeCommand('claudeReview.rejectChange', editor.document.uri, ReviewController.locator(a));
  await waitFor('A undone', () => hunkCount('loc.txt') === 2, 8000, 'loc.txt');
  // B's old lens still carries its old curStart, which another hunk may now have.
  await vscode.commands.executeCommand('claudeReview.acceptChange', editor.document.uri, staleB);
  const left = t.model.exactHunks();
  assert.strictEqual(left.length, 1, state('loc.txt'));
  assert.deepStrictEqual(left[0].added, ['SIX\n'], 'C is still pending; B was kept');
});

test('review finding: file commands work from the diff editor\'s baseline side', async () => {
  fs.writeFileSync(file('l.txt'), lines('x', 'y'));
  claudeEdit('l.txt', lines('x', 'Y'));
  await waitFor('l listed', () => inList('l.txt'), 8000, 'l.txt');
  const t = tracked('l.txt');
  const left = vscode.Uri.from({ scheme: 'claude-review-baseline', path: t.uri.path, query: t.key });
  await vscode.commands.executeCommand('claudeReview.keepFile', left.toString());
  await waitFor('l kept', () => !inList('l.txt'), 8000, 'l.txt');
});

test('floating bar: Keep All and Undo All copies act on the editor they are in', async () => {
  fs.writeFileSync(file('bar.txt'), lines('p', 'q'));
  fs.writeFileSync(file('bar2.txt'), lines('r', 's'));
  claudeEdit('bar.txt', lines('P', 'q'));
  claudeEdit('bar2.txt', lines('R', 's'));
  await waitFor('both listed', () => inList('bar.txt') && inList('bar2.txt'), 8000, 'bar.txt');
  // The editor/content bar passes the editor's document URI.
  await vscode.commands.executeCommand('claudeReview.toolbar.keepFile', vscode.Uri.file(file('bar.txt')));
  await waitFor('bar kept', () => !inList('bar.txt'), 8000, 'bar.txt');
  assert.strictEqual(fs.readFileSync(file('bar.txt'), 'utf8'), lines('P', 'q'));
  await vscode.commands.executeCommand('claudeReview.toolbar.undoFile', vscode.Uri.file(file('bar2.txt')));
  await waitFor('bar2 undone', () => !inList('bar2.txt'), 8000, 'bar2.txt');
  assert.strictEqual(fs.readFileSync(file('bar2.txt'), 'utf8'), lines('r', 's'));
});


// -----------------------------------------------------------------------------
// Claude's terminal commands. The real hook snapshots a Git repository inside
// the workspace around each simulated command.

const REPO = path.join(WS, 'repo');
function gitRepo() {
  if (fs.existsSync(path.join(REPO, '.git'))) return;
  fs.mkdirSync(REPO, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: REPO });
}
let bashCalls = 0;
const bashInput = (id) => ({ session_id: 'it', cwd: REPO, tool_name: 'Bash', tool_use_id: id, tool_input: { command: `simulated ${id}` } });
const bashPre = (id) => hook.handle('pre', bashInput(id));
const bashPost = (id) => hook.handle('post', bashInput(id));
const bashOpen = (id) => api.controller.openBashWindows().some((w) => w.toolUseId === id);
const readConfig = () => JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));

test('Bash: a command changes an open file already under review: Claude\'s change, earlier hunks kept', async () => {
  gitRepo();
  const name = 'repo/r1.txt';
  const base = lines('a', 'b', 'c', 'd', 'e');
  fs.writeFileSync(file(name), base);
  const editor = await open(name);
  claudeEdit(name, lines('A', 'b', 'c', 'd', 'e'));
  await waitFor('first hunk', () => hunkCount(name) === 1, 8000, name);
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  const after = lines('A', 'b', 'C', 'd', 'e');
  fs.writeFileSync(file(name), after);
  // VS Code reloads the file before the post hook runs: it must already count as Claude's.
  await waitFor('VS Code reloads', () => editor.document.getText() === after, 8000, name);
  await sleep(150);
  assert.strictEqual(hunkCount(name), 2, state(name));
  assert.strictEqual(tracked(name).model.baselineText(), base);
  bashPost(id);
  await waitFor('Bash window closed', () => !bashOpen(id), 8000, name);
  await sleep(300);
  assert.strictEqual(hunkCount(name), 2, state(name));
  assert.strictEqual(tracked(name).model.baselineText(), base);
  await vscode.commands.executeCommand('claudeReview.keepFile', editor.document.uri);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('Bash: a command changes an open file with no baseline: it appears for review', async () => {
  gitRepo();
  const name = 'repo/r2.txt';
  fs.writeFileSync(file(name), lines('x', 'y', 'z'));
  const editor = await open(name);
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  fs.writeFileSync(file(name), lines('x', 'Y', 'z', 'w'));
  await waitFor('VS Code reloads', () => editor.document.getText() === lines('x', 'Y', 'z', 'w'), 8000, name);
  bashPost(id);
  await waitFor('listed', () => inList(name), 8000, name);
  const t = tracked(name);
  assert.strictEqual(t.model.baselineText(), lines('x', 'y', 'z'));
  assert.deepStrictEqual(t.model.exactHunks().map((h) => [h.removed, h.added]), [[['y\n'], ['Y\n']], [[], ['w\n']]]);
  await vscode.commands.executeCommand('claudeReview.keepFile', editor.document.uri);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('Bash: typing while a command runs is the user\'s', async () => {
  gitRepo();
  const name = 'repo/r3.txt';
  fs.writeFileSync(file(name), lines('1', '2', '3', '4'));
  const editor = await open(name);
  claudeEdit(name, lines('1', 'TWO', '3', '4'));
  await waitFor('hunk', () => hunkCount(name) === 1, 8000, name);
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  await waitFor('Bash window open', () => bashOpen(id));
  // The first keystroke in a clean document: VS Code reports it as not dirty.
  await editor.edit((eb) => eb.insert(new vscode.Position(3, 0), 'typed '));
  await sleep(300);
  // Outside every hunk: it went into the baseline, so it is not a change to review.
  assert.strictEqual(hunkCount(name), 1, state(name));
  assert.strictEqual(tracked(name).model.baselineText(), lines('1', '2', '3', 'typed 4'));
  bashPost(id);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await vscode.commands.executeCommand('claudeReview.keepFile', editor.document.uri);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('Bash: a command window with no end event closes after its timeout', async () => {
  gitRepo();
  const name = 'repo/r4.txt';
  fs.writeFileSync(file(name), lines('p', 'q', 'r', 's', 't'));
  const editor = await open(name);
  claudeEdit(name, lines('P', 'q', 'r', 's', 't'));
  await waitFor('hunk', () => hunkCount(name) === 1, 8000, name);
  // A bash-pre written almost 11 minutes ago (Claude Code's Bash timeout is 10).
  const id = 'toolu_it_stale';
  const ms = Date.now() - 11 * 60_000 + 3000;
  const ts = `${String(ms).padStart(13, '0')}.000`;
  fs.writeFileSync(
    path.join(HOME, 'store', 'events', `${ts}-${id}-bash-pre.json`),
    JSON.stringify({ kind: 'bash-pre', repoRoot: REPO, toolUseId: id, sessionId: 'it', ts }),
  );
  await waitFor('Bash window open', () => bashOpen(id));
  // While it is open, a reload is Claude's.
  fs.writeFileSync(file(name), lines('P', 'q', 'R', 's', 't'));
  await waitFor('reload 1', () => editor.document.lineAt(2).text === 'R', 8000, name);
  await sleep(150);
  assert.strictEqual(hunkCount(name), 2, state(name));
  await waitFor('Bash window closed', () => !bashOpen(id), 8000, name);
  // After it closed, a reload with no event of Claude's is the user's.
  fs.writeFileSync(file(name), lines('P', 'q', 'R', 's', 'T'));
  await waitFor('reload 2', () => editor.document.lineAt(4).text === 'T', 8000, name);
  await sleep(300);
  assert.strictEqual(hunkCount(name), 2, state(name));
  assert.strictEqual(tracked(name).model.baselineText(), lines('p', 'q', 'r', 's', 'T'));
  await vscode.commands.executeCommand('claudeReview.keepFile', editor.document.uri);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('Bash: a deleted file is listed as deleted, opens as a diff, and Keep All, Undo All and recreating it work', async () => {
  gitRepo();
  const name = 'repo/del.txt';
  const content = lines('keep', 'me');
  const deleteByBash = async () => {
    const id = `toolu_it_${++bashCalls}`;
    bashPre(id);
    fs.unlinkSync(file(name));
    bashPost(id);
    await waitFor('listed as deleted', () => inList(name) && tracked(name).missing, 8000, name);
  };

  // Keep All: the deletion stays, the review ends.
  fs.writeFileSync(file(name), content);
  await deleteByBash();
  let t = tracked(name);
  assert.strictEqual(t.model.baselineText(), content);
  assert.match(String(api.tree.getTreeItem(t).description), /deleted/);
  await vscode.commands.executeCommand('claudeReview.openFile', t);
  await waitFor('diff opened', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const stored = api.controller.store.baselineFile(t.key);
  await vscode.commands.executeCommand('claudeReview.keepFile', t);
  await waitFor('baseline removed', () => !inList(name) && !fs.existsSync(stored), 8000, name);
  assert.ok(!fs.existsSync(file(name)));

  // Undo All: the file comes back.
  fs.writeFileSync(file(name), content);
  await deleteByBash();
  await vscode.commands.executeCommand('claudeReview.undoFile', tracked(name));
  await waitFor('restored', () => !inList(name) && fs.existsSync(file(name)), 8000, name);
  assert.strictEqual(fs.readFileSync(file(name), 'utf8'), content);

  // Recreated by hand: a normal tracked file again, compared with the baseline.
  await deleteByBash();
  fs.writeFileSync(file(name), lines('keep', 'you'));
  await waitFor('recreated', () => tracked(name) && !tracked(name).missing && hunkCount(name) === 1, 8000, name);
  t = tracked(name);
  assert.deepStrictEqual(t.model.exactHunks().map((h) => [h.removed, h.added]), [[['me\n'], ['you\n']]]);
  assert.doesNotMatch(String(api.tree.getTreeItem(t).description), /deleted/);
  await vscode.commands.executeCommand('claudeReview.keepFile', t);
  await waitFor('kept', () => !inList(name), 8000, name);
});

test('Bash: a file deleted after its tab was closed is still shown as deleted', async () => {
  gitRepo();
  const name = 'repo/del2.txt';
  fs.writeFileSync(file(name), lines('was', 'open'));
  await open(name);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  // The document outlives its tab.
  assert.ok(vscode.workspace.textDocuments.some((d) => d.uri.fsPath === file(name)));
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  fs.unlinkSync(file(name));
  bashPost(id);
  await waitFor('listed as deleted', () => inList(name) && tracked(name).missing, 8000, name);
  assert.strictEqual(tracked(name).model.baselineText(), lines('was', 'open'));
  await vscode.commands.executeCommand('claudeReview.undoFile', tracked(name));
  await waitFor('restored', () => !inList(name) && fs.existsSync(file(name)), 8000, name);
});

test('review finding: a file open in a tab that a command deletes is reviewed as deleted, and survives closing the tab', async () => {
  gitRepo();
  const name = 'repo/opendel.txt';
  fs.writeFileSync(file(name), lines('open', 'file'));
  await open(name);
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  fs.unlinkSync(file(name));
  bashPost(id);
  await waitFor('listed as deleted', () => inList(name) && tracked(name).missing, 8000, name);
  assert.strictEqual(tracked(name).model.baselineText(), lines('open', 'file'));
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await sleep(500);
  assert.ok(inList(name), 'still listed after closing its tab');
  assert.ok(fs.existsSync(api.controller.store.baselineFile(tracked(name).key)));
  await vscode.commands.executeCommand('claudeReview.undoFile', tracked(name));
  await waitFor('restored', () => !inList(name) && fs.existsSync(file(name)), 8000, name);
  assert.strictEqual(fs.readFileSync(file(name), 'utf8'), lines('open', 'file'));
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('review finding: an open file already under review that a command deletes is shown as deleted', async () => {
  gitRepo();
  const name = 'repo/revdel.txt';
  fs.writeFileSync(file(name), lines('a', 'b'));
  const editor = await open(name);
  claudeEdit(name, lines('A', 'b'));
  await waitFor('hunk', () => hunkCount(name) === 1 && editor.document.getText() === lines('A', 'b'), 8000, name);
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  fs.unlinkSync(file(name));
  bashPost(id);
  await waitFor('shown as deleted', () => tracked(name)?.missing, 8000, name);
  // The deletion is reviewed against the baseline from before Claude's edit.
  assert.deepStrictEqual(tracked(name).model.exactHunks().map((h) => [h.removed, h.added]), [[['a\n', 'b\n'], []]]);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('claudeReview.keepFile', tracked(name));
  await waitFor('kept', () => !tracked(name), 8000, name);
});

test('review finding: a deleted file restored by hand while VS Code still holds its document keeps a sound baseline', async () => {
  gitRepo();
  const name = 'repo/lingerdel.txt';
  fs.writeFileSync(file(name), lines('l1', 'l2', 'l3'));
  await open(name);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  fs.unlinkSync(file(name));
  bashPost(id);
  await waitFor('listed as deleted', () => inList(name) && tracked(name).missing, 8000, name);
  // Restored right away (before the 2 s poll), with other content: the old document reloads.
  fs.writeFileSync(file(name), lines('l1', 'L2', 'l3', 'l4'));
  await waitFor('back as a normal file', () => tracked(name) && !tracked(name).missing && hunkCount(name) > 0, 8000, name);
  await sleep(500);
  const t = tracked(name);
  assert.strictEqual(t.model.baselineText(), lines('l1', 'l2', 'l3'), state(name));
  assert.strictEqual(t.model.currentText(), lines('l1', 'L2', 'l3', 'l4'), state(name));
  await sleep(500);
  assert.strictEqual(JSON.parse(fs.readFileSync(api.controller.store.baselineFile(t.key), 'utf8')).content, lines('l1', 'l2', 'l3'));
  await vscode.commands.executeCommand('claudeReview.keepFile', t);
  await waitFor('kept', () => !inList(name), 8000, name);
});

test('review finding: a command changing a file whose tab closed is reviewed even if its post event comes before the reload', async () => {
  gitRepo();
  const name = 'repo/stale.txt';
  fs.writeFileSync(file(name), lines('one', 'two', 'three'));
  await open(name);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const id = `toolu_it_${++bashCalls}`;
  bashPre(id);
  fs.writeFileSync(file(name), lines('one', 'TWO', 'three'));
  bashPost(id);
  // Handle the events now, before VS Code can reload the closed tab's document.
  api.controller.processEvents();
  await sleep(1500);
  assert.ok(inList(name), state(name));
  assert.deepStrictEqual(tracked(name).model.exactHunks().map((h) => [h.removed, h.added]), [[['two\n'], ['TWO\n']]]);
  await vscode.commands.executeCommand('claudeReview.keepFile', tracked(name));
  await waitFor('kept', () => !inList(name), 8000, name);
});

test('Bash: settings reach the hook; too many files shows a warning; capture can be turned off', async () => {
  gitRepo();
  const cfg = () => vscode.workspace.getConfiguration('claudeReview');
  await cfg().update('maxBashFiles', 2, vscode.ConfigurationTarget.Global);
  await waitFor('config.json follows maxBashFiles', () => readConfig().bash.maxFiles === 2);
  try {
    const id = `toolu_it_${++bashCalls}`;
    bashPre(id);
    for (const n of ['m1', 'm2', 'm3']) fs.writeFileSync(file(`repo/${n}.txt`), `${n}\n`);
    bashPost(id);
    await waitFor('warning shown', () => api.bashWarnings.some((m) => m === "Claude's command changed 3 files. They were not added to the review."));
    await sleep(300);
    for (const n of ['m1', 'm2', 'm3']) assert.ok(!tracked(`repo/${n}.txt`), n);
  } finally {
    await cfg().update('maxBashFiles', undefined, vscode.ConfigurationTarget.Global);
  }
  await waitFor('config.json back to the default', () => readConfig().bash.maxFiles === 100);

  await cfg().update('captureBashEdits', false, vscode.ConfigurationTarget.Global);
  try {
    await waitFor('config.json follows captureBashEdits', () => readConfig().bash.enabled === false);
    fs.writeFileSync(file('repo/off.txt'), 'one\n');
    const id = `toolu_it_${++bashCalls}`;
    bashPre(id);
    fs.writeFileSync(file('repo/off.txt'), 'two\n');
    bashPost(id);
    await sleep(2500);
    assert.ok(!bashOpen(id));
    assert.ok(!tracked('repo/off.txt'));
  } finally {
    await cfg().update('captureBashEdits', undefined, vscode.ConfigurationTarget.Global);
  }
  await waitFor('config.json enabled again', () => readConfig().bash.enabled === true);
});

test('Updates: the check reads the latest release, coordinates through globalState, fails silently, and runs from the command', async () => {
  const http = require('http');
  const requests = [];
  let answer = { status: 200, headers: {}, body: JSON.stringify({ tag_name: 'v99.0.0', draft: false, prerelease: false }) };
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, accept: req.headers.accept, ua: req.headers['user-agent'] });
    res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
    res.end(answer.body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.CLAUDE_REVIEW_UPDATE_API = `http://127.0.0.1:${server.address().port}/repos/o/r/releases/latest`;
  const checker = api.updates.checker;
  const state = checker.deps.state;
  const realUi = checker.deps.ui;
  const realRun = checker.deps.runUpdate;
  const calls = [];
  let choice;
  checker.deps.ui = {
    offerUpdate: async (v) => {
      calls.push(`offer ${v}`);
      return choice;
    },
    upToDate: async (v) => void calls.push(`upToDate ${v}`),
    needsReload: async (v) => void calls.push(`needsReload ${v}`),
    checkFailed: async (r) => void calls.push(`failed ${r}`),
  };
  checker.deps.runUpdate = async (v) => void calls.push(`run ${v}`);
  const LAST = 'claudeReview.update.lastCheckTime';
  const longAgo = () => state.update(LAST, Date.now() - 2 * 60 * 60 * 1000);
  const config = vscode.workspace.getConfiguration('claudeReview');
  try {
    // The command checks at once and offers the newer version; Skip is remembered in globalState.
    choice = 'skip';
    await vscode.commands.executeCommand('claudeReview.checkForUpdates');
    assert.deepStrictEqual(calls, ['offer 99.0.0']);
    assert.strictEqual(state.get('claudeReview.update.skippedVersion'), '99.0.0');
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].url, '/repos/o/r/releases/latest');
    assert.strictEqual(requests[0].accept, 'application/vnd.github+json');
    assert.match(requests[0].ua, /^claude-review-vscode\/\d+\.\d+\.\d+/);

    // A scheduled check right after is skipped without a request; an hour later it runs, and respects the skip.
    assert.strictEqual((await checker.check(false)).outcome, 'recent');
    assert.strictEqual(requests.length, 1);
    await longAgo();
    assert.strictEqual((await checker.check(false)).outcome, 'skipped');
    assert.strictEqual(requests.length, 2);

    // Failures: silent when scheduled, reported when asked for.
    answer = { status: 403, headers: { 'x-ratelimit-reset': `${Math.floor(Date.now() / 1000) + 600}` }, body: '{"message":"API rate limit exceeded"}' };
    await longAgo();
    assert.strictEqual((await checker.check(false)).outcome, 'failed');
    assert.strictEqual(calls.length, 1);
    await vscode.commands.executeCommand('claudeReview.checkForUpdates');
    assert.match(calls[1], /^failed GitHub answered HTTP 403 \(rate limited until /);
    answer = { status: 200, headers: {}, body: '<html>' };
    assert.strictEqual((await checker.check(true)).outcome, 'failed');
    assert.match(calls[2], /not JSON/);

    // Up to date: said only when asked.
    const current = vscode.extensions.getExtension(EXT_ID).packageJSON.version;
    answer = { status: 200, headers: {}, body: JSON.stringify({ tag_name: `v${current}` }) };
    await vscode.commands.executeCommand('claudeReview.checkForUpdates');
    assert.strictEqual(calls[3], `upToDate ${current}`);

    // The setting turns scheduled checks off, not the command.
    await config.update('checkForUpdates', false, vscode.ConfigurationTarget.Global);
    await longAgo();
    assert.strictEqual((await checker.check(false)).outcome, 'disabled');
    assert.strictEqual((await checker.check(true)).outcome, 'upToDate');
  } finally {
    checker.deps.ui = realUi;
    checker.deps.runUpdate = realRun;
    delete process.env.CLAUDE_REVIEW_UPDATE_API;
    await config.update('checkForUpdates', undefined, vscode.ConfigurationTarget.Global);
    server.close();
  }
});

test('Updates: Update now waits for the installer in a terminal, then records the installed version', async () => {
  const state = api.updates.checker.deps.state;
  const notes = [];
  const notify = {
    installed: async (v, restart) => void notes.push(`installed ${v} restart=${restart}`),
    failed: async (v) => void notes.push(`failed ${v}`),
  };
  // Stand-ins for install.sh: they get the result file through the terminal's environment, as install.js does.
  const ok = `printf '{"ok":true,"version":"98.0.0","argvChanged":false,"restartNeeded":false}' > "$CLAUDE_REVIEW_UPDATE_RESULT"`;
  const okRestart = `printf '{"ok":true,"version":"98.0.1","argvChanged":true,"restartNeeded":true}' > "$CLAUDE_REVIEW_UPDATE_RESULT"`;
  const bad = `printf '{"ok":false,"error":"boom"}' > "$CLAUDE_REVIEW_UPDATE_RESULT"`;
  try {
    assert.strictEqual(await api.updates.runInTerminal('98.0.0', ok, notify), 'installed');
    assert.strictEqual(state.get('claudeReview.update.installedVersion'), '98.0.0');
    assert.strictEqual(api.updates.checker.awaitingReload(), '98.0.0');
    assert.strictEqual(await api.updates.runInTerminal('98.0.1', okRestart, notify), 'installed');
    assert.strictEqual(await api.updates.runInTerminal('98.0.2', bad, notify), 'failed');
    assert.deepStrictEqual(notes, ['installed 98.0.0 restart=false', 'installed 98.0.1 restart=true', 'failed 98.0.2']);
    // A terminal closed before the installer reports back ends the wait quietly.
    const before = new Set(vscode.window.terminals);
    const run = api.updates.runInTerminal('98.0.3', 'sleep 30', notify);
    let mine;
    await waitFor('update terminal', () => (mine = vscode.window.terminals.find((t) => !before.has(t))));
    await sleep(1500);
    mine.dispose();
    assert.strictEqual(await run, 'closed');
    assert.strictEqual(notes.length, 3);
    // A command that ends without writing the result (curl failed, bash ran nothing) is a failure.
    assert.strictEqual(await api.updates.runInTerminal('98.0.4', 'true', notify), 'failed');
    assert.deepStrictEqual(notes.slice(3), ['failed 98.0.4']);
  } finally {
    await state.update('claudeReview.update.installedVersion', undefined);
    await state.update('claudeReview.update.installedTime', undefined);
    for (const t of vscode.window.terminals) if (t.name.endsWith(' Update')) t.dispose();
  }
});

// Keeps every pending change, so it stays last.
test('floating bar on a file without changes: Review Next File and Keep All Changes', async () => {
  fs.writeFileSync(file('plain.txt'), lines('nothing', 'here'));
  fs.writeFileSync(file('nb.txt'), lines('t', 'u'));
  fs.writeFileSync(file('nb2.txt'), lines('v', 'w'));
  claudeEdit('nb.txt', lines('T', 'u'));
  claudeEdit('nb2.txt', lines('V', 'w'));
  await waitFor('both listed', () => inList('nb.txt') && inList('nb2.txt'), 8000, 'nb.txt');
  await open('plain.txt');
  // The bar passes the URI of the editor it is in, here a file with no review.
  const first = path.basename(api.controller.reviewList()[0].path);
  await vscode.commands.executeCommand('claudeReview.toolbar.nextFile', vscode.Uri.file(file('plain.txt')));
  await waitFor('first review file opened', () => path.basename(vscode.window.activeTextEditor.document.uri.fsPath) === first);
  await open('plain.txt');
  await vscode.commands.executeCommand('claudeReview.toolbar.keepAllFiles', vscode.Uri.file(file('plain.txt')));
  await waitFor('everything kept', () => api.controller.reviewList().length === 0, 8000, 'nb.txt');
  assert.strictEqual(fs.readFileSync(file('nb.txt'), 'utf8'), lines('T', 'u'));
  assert.strictEqual(fs.readFileSync(file('nb2.txt'), 'utf8'), lines('V', 'w'));
});

module.exports.run = async function run() {
  let failures = 0;
  // CR_ONLY=<text>: run only tests whose name contains it (and activation, which every test needs).
  const only = process.env.CR_ONLY;
  const selected = only ? tests.filter((t, i) => i === 0 || t.name.includes(only)) : tests;
  for (const { name, fn } of selected) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failures++;
      console.log(`  ✗ ${name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 14).join('\n    ') : err}`);
    }
  }
  console.log(`${selected.length - failures} passed, ${failures} failed (${MODE})`);
  if (failures) throw new Error(`${failures} integration test(s) failed`);
};
