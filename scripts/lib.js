'use strict';
/*
 * Shared helpers for install.js and uninstall.js. The JSON editing functions
 * are pure (text in, text out) and keep comments and formatting, using
 * jsonc-parser. esbuild inlines jsonc-parser so the scripts ship as single files.
 */
const { applyEdits, findNodeAtLocation, modify, parse, parseTree, printParseErrorCode } = require('jsonc-parser');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const EXTENSION_ID = 'be-code.claude-review';
/** PreToolUse and PostToolUse: the file editing tools, and the shell tools (PowerShell is Claude Code's shell on Windows). */
const HOOK_MATCHER = 'Edit|MultiEdit|Write|Bash|PowerShell';
/** PostToolUseFailure: a shell command that exits non-zero is reported here, not to PostToolUse. */
const FAILURE_MATCHER = 'Bash|PowerShell';
/** Our hook entries: event, the phase argument its command gets, matcher. */
const HOOK_EVENTS = [
  ['PreToolUse', 'pre', HOOK_MATCHER],
  ['PostToolUse', 'post', HOOK_MATCHER],
  ['PostToolUseFailure', 'post', FAILURE_MATCHER],
];
const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } };

// -----------------------------------------------------------------------------
// Paths

function homeDir() {
  // Tests point this somewhere else.
  return process.env.CLAUDE_REVIEW_INSTALL_HOME || os.homedir();
}

function paths(insiders) {
  const home = homeDir();
  const reviewHome = path.join(home, '.claude-review');
  return {
    home,
    reviewHome,
    binDir: path.join(reviewHome, 'bin'),
    hookFile: path.join(reviewHome, 'bin', 'hook.js'),
    storeDir: path.join(reviewHome, 'store'),
    argvJson: path.join(home, insiders ? '.vscode-insiders' : '.vscode', 'argv.json'),
    claudeSettings: path.join(home, '.claude', 'settings.json'),
  };
}

// -----------------------------------------------------------------------------
// JSON with comments
//
// Additions use jsonc-parser's modify(). Removals do not: jsonc-parser 3.3.1
// corrupts the text when deleting the last element of an array or the last
// property before a trailing comma. Instead we cut the exact text range of
// the node, found with parseTree, so comments elsewhere survive. Every result
// is parsed again before it is returned; an edit that would produce invalid
// JSON throws, and nothing is written.

const BOM = '﻿';

function parseErrors(text) {
  const errors = [];
  const value = parse(text, errors, { allowTrailingComma: true });
  return { value, errors };
}

function parseOrThrow(text, file) {
  const { value, errors } = parseErrors(text);
  if (errors.length) {
    const e = errors[0];
    throw new Error(`${file} is not valid JSON (${printParseErrorCode(e.error)} at offset ${e.offset}). Fix it and run again.`);
  }
  return value;
}

/**
 * Run an edit on `text` with any byte order mark set aside, then check the
 * result still parses. `fn` returns the new text, or undefined for "no change".
 */
function editJson(text, file, fn) {
  const bom = text.startsWith(BOM) ? BOM : '';
  const body = bom ? text.slice(1) : text;
  const out = fn(body);
  if (out === undefined || out === body) return { text, changed: false };
  const { errors } = parseErrors(out);
  if (errors.length) {
    throw new Error(`Editing ${file} would make it invalid JSON (${printParseErrorCode(errors[0].error)}); left it unchanged. Please report this.`);
  }
  return { text: bom + out, changed: true };
}

/** The index of the comma after `pos`, past whitespace only, or -1. */
function commaAfter(text, pos) {
  let j = pos;
  while (j < text.length && /\s/.test(text[j])) j++;
  return text[j] === ',' ? j : -1;
}

/** The start of the line `offset` is on, when only spaces and tabs come before it there; else -1. */
function lineStartIfAlone(text, offset) {
  let k = offset;
  while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
  return k === 0 || text[k - 1] === '\n' ? k : -1;
}

/** Cut `node` and the comma after it (at `comma`), and its whole line when nothing else is on it. */
function cutWithOwnComma(text, node, comma) {
  let start = node.offset;
  let end = comma + 1;
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end++;
  const ls = lineStartIfAlone(text, node.offset);
  if (ls >= 0) {
    const eol = text[end] === '\n' ? 1 : text[end] === '\r' && text[end + 1] === '\n' ? 2 : 0;
    if (eol) {
      start = ls;
      end += eol;
    }
  }
  return text.slice(0, start) + text.slice(end);
}

/**
 * Cut an array element or object property node out of `text`, with one comma.
 * Comments next to other nodes stay: only our node, our comma, and the line we
 * were alone on go.
 */
function removeNode(text, node) {
  const siblings = node.parent.children;
  const i = siblings.indexOf(node);
  const nodeEnd = node.offset + node.length;
  let start;
  let end;
  if (i < siblings.length - 1) {
    const comma = commaAfter(text, nodeEnd);
    if (comma >= 0) return cutWithOwnComma(text, node, comma);
    // A comment between us and our comma: up to the next sibling (the comment goes too).
    start = node.offset;
    end = siblings[i + 1].offset;
  } else if (i > 0) {
    // Last of several. With a trailing comma, cut ours and leave the one before as the trailing comma.
    const trailing = commaAfter(text, nodeEnd);
    if (trailing >= 0) return cutWithOwnComma(text, node, trailing);
    const prev = siblings[i - 1];
    const comma = commaAfter(text, prev.offset + prev.length);
    const ls = lineStartIfAlone(text, node.offset);
    if (comma >= 0 && ls > comma) {
      // Alone on our line: cut from the line break before it, so a comment after the comma stays. Then the comma.
      let from = ls - 1;
      if (from > comma + 1 && text[from - 1] === '\r') from--;
      const out = text.slice(0, from) + text.slice(nodeEnd);
      return out.slice(0, comma) + out.slice(comma + 1);
    }
    // Same line as the previous sibling (or a comment before the comma): from the end of the previous sibling.
    start = comma >= 0 ? comma : prev.offset + prev.length;
    end = nodeEnd;
  } else {
    // Only child: the node plus a trailing comma after it, if any.
    start = node.offset;
    end = node.offset + node.length;
    let j = end;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === ',') end = j + 1;
  }
  return text.slice(0, start) + text.slice(end);
}

/**
 * Make argv.json's enable-proposed-api a list that holds the extension exactly
 * once, keeping every other entry and all comments. A value that is not a list
 * becomes one (a lone string is kept as its first entry). Returns { text, changed }.
 */
function addProposedApi(text, id = EXTENSION_ID, file = 'argv.json') {
  return editJson(text, file, (body) => {
    let out = body.trim() ? body : '{}\n';
    const value = parseOrThrow(out, file);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${file} is not a JSON object. Fix it and run again.`);
    }
    const list = value['enable-proposed-api'];
    if (!Array.isArray(list)) {
      const entries = typeof list === 'string' && list !== id ? [list, id] : [id];
      return applyEdits(out, modify(out, ['enable-proposed-api'], entries, FORMAT));
    }
    const count = list.filter((x) => x === id).length;
    if (count === 1) return undefined;
    if (count === 0) {
      return applyEdits(out, modify(out, ['enable-proposed-api', list.length], id, { ...FORMAT, isArrayInsertion: true }));
    }
    // Listed more than once: cut every copy after the first, last first.
    for (;;) {
      const arr = findNodeAtLocation(parseTree(out, [], { allowTrailingComma: true }), ['enable-proposed-api']);
      const copies = (arr.children || []).filter((c) => c.type === 'string' && c.value === id);
      if (copies.length <= 1) break;
      out = removeNode(out, copies[copies.length - 1]);
    }
    return out;
  });
}

/** Does argv.json list the extension in enable-proposed-api? False if it cannot be parsed. */
function hasProposedApi(text, id = EXTENSION_ID) {
  if (!text || !text.trim()) return false;
  const { value, errors } = parseErrors(text.startsWith(BOM) ? text.slice(1) : text);
  return !errors.length && !!value && Array.isArray(value['enable-proposed-api']) && value['enable-proposed-api'].includes(id);
}

/** Remove the extension from argv.json's enable-proposed-api list, and the key if the list is then empty. */
function removeProposedApi(text, id = EXTENSION_ID, file = 'argv.json') {
  if (!text.trim()) return { text, changed: false };
  return editJson(text, file, (body) => {
    parseOrThrow(body, file);
    let out = body;
    let changed = false;
    for (;;) {
      const arr = findNodeAtLocation(parseTree(out, [], { allowTrailingComma: true }), ['enable-proposed-api']);
      if (!arr || arr.type !== 'array') break;
      const el = (arr.children || []).find((c) => c.type === 'string' && c.value === id);
      if (!el) {
        if (changed && (arr.children || []).length === 0) out = removeNode(out, arr.parent);
        break;
      }
      out = removeNode(out, el);
      changed = true;
    }
    return changed ? out : undefined;
  });
}

/** A hook command that runs our installed hook.js (any quoting, any node path, any OS separators). */
function isOurHookCommand(command) {
  return typeof command === 'string' && /[\\/]\.claude-review[\\/]bin[\\/]hook\.js\b/.test(command);
}

/** The command Claude Code runs. Absolute, quoted path so it works in sh, Git Bash and PowerShell. */
function hookCommand(nodeCommand, hookFile, phase) {
  const file = hookFile.split(path.sep).join('/');
  const node = /[\s"]/.test(nodeCommand) ? `"${nodeCommand}"` : nodeCommand;
  return `${node} "${file}" ${phase}`;
}

/** Where our hooks are in the parsed settings: [{ group, hook, command }]. */
function findOurHooks(value, event) {
  const groups = value && value.hooks && Array.isArray(value.hooks[event]) ? value.hooks[event] : [];
  const out = [];
  groups.forEach((g, gi) => {
    const hooks = Array.isArray(g && g.hooks) ? g.hooks : [];
    hooks.forEach((h, hi) => {
      if (isOurHookCommand(h && h.command)) out.push({ group: gi, hook: hi, command: h.command });
    });
  });
  return out;
}

/** Every hook event in the parsed settings, ours or not (an older version may have used other events). */
function hookEventsIn(value) {
  return value && value.hooks && typeof value.hooks === 'object' && !Array.isArray(value.hooks) ? Object.keys(value.hooks) : [];
}

/**
 * Are our hooks exactly what this version installs? One entry per event in
 * HOOK_EVENTS, with the right command and matcher, and none anywhere else.
 */
function ourHooksUpToDate(value, commands) {
  const wanted = new Map(HOOK_EVENTS.map(([event, phase, matcher]) => [event, { command: commands[phase], matcher }]));
  for (const event of new Set([...hookEventsIn(value), ...wanted.keys()])) {
    const ours = findOurHooks(value, event);
    const want = wanted.get(event);
    if (!want) {
      if (ours.length) return false;
      continue;
    }
    if (ours.length !== 1) return false;
    const [o] = ours;
    if (o.command !== want.command) return false;
    const group = value.hooks[event][o.group];
    if (group.matcher !== want.matcher) return false;
    const hook = group.hooks[o.hook];
    if (hook.type !== 'command') return false;
  }
  return true;
}

/**
 * Refuse shapes the edits below cannot handle, with a message the user can act
 * on: "hooks" twice (the parser keeps the last, the editor finds the first),
 * or "hooks" or one of our events that is not an object or list.
 */
function checkHooksShape(text, value, file) {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  const hooksProps = (tree && tree.children ? tree.children : []).filter((c) => c.children && c.children[0].value === 'hooks');
  if (hooksProps.length > 1) throw new Error(`${file} has "hooks" more than once. Merge them into one and run again.`);
  if (!('hooks' in value)) return;
  const hooks = value.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error(`"hooks" in ${file} is not an object. Fix it (or remove it) and run again.`);
  }
  for (const [event] of HOOK_EVENTS) {
    if (event in hooks && !Array.isArray(hooks[event])) {
      throw new Error(`"hooks.${event}" in ${file} is not a list. Fix it (or remove it) and run again.`);
    }
  }
}

/**
 * Add or update the PreToolUse, PostToolUse and PostToolUseFailure hooks in
 * Claude Code's settings.json, next to any other hooks. Our entries are found
 * by their command (the path of our installed hook.js). When they are already
 * exactly right nothing changes; otherwise every entry of ours is removed (from
 * any event, including duplicates and ones an older version wrote) and the
 * current ones are added. Other hooks and comments stay. Running twice is safe.
 */
function addHooks(text, commands, file = 'settings.json') {
  return editJson(text, file, (body) => {
    let out = body.trim() ? body : '{}\n';
    const start = parseOrThrow(out, file);
    if (!start || typeof start !== 'object' || Array.isArray(start)) {
      throw new Error(`${file} is not a JSON object. Fix it and run again.`);
    }
    checkHooksShape(out, start, file);
    if (ourHooksUpToDate(start, commands)) return undefined;
    out = removeOurHooks(out, file);
    for (const [event, phase, matcher] of HOOK_EVENTS) {
      const value = parseOrThrow(out, file) || {};
      const groups = value.hooks && Array.isArray(value.hooks[event]) ? value.hooks[event] : undefined;
      const entry = { matcher, hooks: [{ type: 'command', command: commands[phase] }] };
      const edits = groups
        ? modify(out, ['hooks', event, groups.length], entry, { ...FORMAT, isArrayInsertion: true })
        : modify(out, ['hooks', event], [entry], FORMAT);
      out = applyEdits(out, edits);
    }
    return out;
  });
}

/**
 * Cut every hook of ours out of `body` (already parsed once by the caller),
 * from any event. Drops a matcher group if only our hook was in it, an event
 * if we emptied its list, and "hooks" if we emptied it.
 */
function removeOurHooks(body, file) {
  let out = body;
  let changed = false;
  for (const event of hookEventsIn(parseOrThrow(out, file))) {
    let touched = false;
    // Remove one node at a time, re-parsing in between, last first.
    for (;;) {
      const ours = findOurHooks(parseOrThrow(out, file), event);
      if (!ours.length) break;
      const target = ours[ours.length - 1];
      const tree = parseTree(out, [], { allowTrailingComma: true });
      const hooksArr = findNodeAtLocation(tree, ['hooks', event, target.group, 'hooks']);
      const node = hooksArr.children.length === 1
        ? findNodeAtLocation(tree, ['hooks', event, target.group])
        : hooksArr.children[target.hook];
      out = removeNode(out, node);
      changed = touched = true;
    }
    if (touched) {
      const arr = findNodeAtLocation(parseTree(out, [], { allowTrailingComma: true }), ['hooks', event]);
      if (arr && arr.type === 'array' && (arr.children || []).length === 0) out = removeNode(out, arr.parent);
    }
  }
  if (changed) {
    const hooks = findNodeAtLocation(parseTree(out, [], { allowTrailingComma: true }), ['hooks']);
    if (hooks && hooks.type === 'object' && (hooks.children || []).length === 0) out = removeNode(out, hooks.parent);
  }
  return out;
}

/** Remove our hooks (see removeOurHooks). Everything else, comments included, stays. */
function removeHooks(text, file = 'settings.json') {
  if (!text.trim()) return { text, changed: false };
  return editJson(text, file, (body) => {
    parseOrThrow(body, file);
    const out = removeOurHooks(body, file);
    return out === body ? undefined : out;
  });
}

// -----------------------------------------------------------------------------
// Processes and prompts

/**
 * Quote one argument for cmd.exe. On Windows we must run through the shell
 * (`code` is a .cmd file), and then Node joins arguments with spaces without
 * quoting them, so a path with a space would split in two.
 */
function quoteWinArg(arg) {
  if (arg === '') return '""';
  return /[\s"&|<>^()%!]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

function run(cmd, args, opts = {}) {
  const win = process.platform === 'win32';
  const res = win
    ? spawnSync([cmd, ...args].map(quoteWinArg).join(' '), { encoding: 'utf8', shell: true, ...opts })
    : spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error };
}

/**
 * Is VS Code (or Insiders) running? Returns undefined when it cannot tell.
 * Uses ps rather than pgrep: BSD pgrep on macOS leaves out its own ancestors,
 * so it misses VS Code when the installer runs in VS Code's terminal.
 */
function vscodeRunning(insiders) {
  if (process.platform === 'win32') {
    const image = insiders ? 'Code - Insiders.exe' : 'Code.exe';
    const res = run('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH']);
    return res.error ? undefined : res.stdout.toLowerCase().includes(image.toLowerCase());
  }
  const res = run('ps', process.platform === 'darwin' ? ['-axo', 'comm='] : ['-eo', 'comm=']);
  if (res.error || res.status !== 0) return undefined;
  const names = res.stdout.split('\n').map((l) => l.trim());
  if (process.platform === 'darwin') {
    const app = insiders ? 'Visual Studio Code - Insiders.app' : 'Visual Studio Code.app';
    return names.some((n) => n.includes(`/${app}/Contents/MacOS/`));
  }
  const exe = insiders ? 'code-insiders' : 'code';
  return names.some((n) => n === exe);
}

/** The VS Code command line tool. */
function findCodeCli(insiders) {
  const name = insiders ? 'code-insiders' : 'code';
  const which = run(process.platform === 'win32' ? 'where' : 'which', [name]);
  if (which.status === 0 && which.stdout.trim()) return name;
  if (process.platform === 'darwin') {
    const app = insiders ? 'Visual Studio Code - Insiders.app' : 'Visual Studio Code.app';
    const bin = `/Applications/${app}/Contents/Resources/app/bin/${name}`;
    if (fs.existsSync(bin)) return bin;
  }
  return undefined;
}

/** `node` if it is on PATH (what Claude Code's shell will find), else this Node's absolute path. */
function nodeCommand() {
  const which = run(process.platform === 'win32' ? 'where' : 'which', ['node']);
  return which.status === 0 && which.stdout.trim() ? 'node' : process.execPath;
}

let stdinGone = false;

/** Ask a question. Resolves null when there is no one to answer (stdin closed). */
function ask(question) {
  if (stdinGone || process.stdin.readableEnded) {
    process.stdout.write(`${question}(no input)\n`);
    return Promise.resolve(null);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    rl.on('close', () => {
      if (!answered) {
        stdinGone = true;
        process.stdout.write('\n');
        resolve(null);
      }
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function confirm(question, opts) {
  if (opts.yes) return true;
  const answer = await ask(`${question} [y/N] `);
  return answer !== null && /^y(es)?$/i.test(answer);
}

/** Wait until VS Code is closed, or the user chooses to continue anyway. */
async function waitForVsCodeClosed(opts) {
  const label = opts.insiders ? 'VS Code Insiders' : 'VS Code';
  for (;;) {
    const running = vscodeRunning(opts.insiders);
    if (running === false) return true;
    if (running === undefined) {
      console.log(`Could not tell whether ${label} is running. Restart it fully when this finishes.`);
      return false;
    }
    if (opts.yes) {
      console.log(`${label} is running. Continuing; restart it fully when this finishes.`);
      return false;
    }
    const answer = await ask(`${label} is running. Quit it fully, then press Enter. Or type "c" to continue anyway: `);
    if (answer === null) {
      console.log(`No input available. Continuing; restart ${label} fully when this finishes.`);
      return false;
    }
    if (/^c/i.test(answer)) {
      console.log('Continuing. You will need to restart VS Code fully.');
      return false;
    }
  }
}

function parseArgs(argv) {
  const opts = { insiders: false, dryRun: false, yes: false, vsix: undefined, resultFile: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--insiders') opts.insiders = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--vsix') opts.vsix = argv[++i];
    else if (a === '--result-file') opts.resultFile = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option ${a}`);
  }
  return opts;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Write `text` to `file`, backing up the old file as <file>.bak first. Returns the backup path. */
function writeWithBackup(file, text, opts) {
  if (opts.dryRun) return undefined;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup;
  if (fs.existsSync(file)) {
    backup = `${file}.bak`;
    fs.copyFileSync(file, backup);
  }
  fs.writeFileSync(file, text);
  return backup;
}

/**
 * Make `dir` hold exactly `files` ({ name: source path }). Each file is
 * written to a temporary name and renamed into place, so a hook that runs
 * meanwhile sees the old or the new file, never a missing or partial one.
 * Anything else in `dir` (left by an earlier version) is deleted afterwards.
 * Returns the names removed.
 */
function replaceDirFiles(dir, files) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // Clearing a symlinked folder would delete files somewhere else.
  if (st && !st.isDirectory()) throw new Error(`${dir} is not a folder (a symlink or a file). Move it away and run again.`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    fs.copyFileSync(source, tmp);
    fs.renameSync(tmp, path.join(dir, name));
  }
  const removed = [];
  for (const entry of fs.readdirSync(dir)) {
    if (Object.prototype.hasOwnProperty.call(files, entry)) continue;
    // Another installer run's file on its way in.
    if (/^\..*\.\d+\.tmp$/.test(entry)) continue;
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    removed.push(entry);
  }
  return removed;
}

/** The version in a package name like claude-review-1.2.0.vsix, or undefined. */
function vsixVersion(file) {
  const m = /-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)\.vsix$/.exec(path.basename(file));
  return m ? m[1] : undefined;
}

module.exports = {
  hasProposedApi,
  removeNode,
  quoteWinArg,
  EXTENSION_ID,
  HOOK_MATCHER,
  FAILURE_MATCHER,
  HOOK_EVENTS,
  paths,
  addProposedApi,
  removeProposedApi,
  addHooks,
  removeHooks,
  hookCommand,
  isOurHookCommand,
  run,
  vscodeRunning,
  findCodeCli,
  nodeCommand,
  confirm,
  waitForVsCodeClosed,
  parseArgs,
  readText,
  writeWithBackup,
  replaceDirFiles,
  vsixVersion,
  ourHooksUpToDate,
};
