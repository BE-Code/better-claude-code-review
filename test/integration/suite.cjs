// Runs inside the VS Code extension host. Simulates Claude Code by calling the
// real hook script around disk writes, then drives the extension's commands.
const vscode = require('vscode');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const MODE = process.env.CR_MODE;
const WS = fs.realpathSync.native(process.env.CR_WORKSPACE);
const hook = require(process.env.CR_HOOK);
const EXT_ID = 'be-code.claude-edit-review';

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
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failures++;
      console.log(`  ✗ ${name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 14).join('\n    ') : err}`);
    }
  }
  console.log(`${tests.length - failures} passed, ${failures} failed (${MODE})`);
  if (failures) throw new Error(`${failures} integration test(s) failed`);
};
