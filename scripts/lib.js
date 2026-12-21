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

/** Cut an array element or object property node out of `text`, with its comma. */
function removeNode(text, node) {
  const siblings = node.parent.children;
  const i = siblings.indexOf(node);
  let start;
  let end;
  if (i < siblings.length - 1) {
    // Up to the next sibling: takes our comma and the space before the next one.
    start = node.offset;
    end = siblings[i + 1].offset;
  } else if (i > 0) {
    // Last of several: from the end of the previous sibling, taking the comma before us.
    const prev = siblings[i - 1];
    start = prev.offset + prev.length;
    end = node.offset + node.length;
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

/** Add the extension to argv.json's enable-proposed-api list. Returns { text, changed }. */
function addProposedApi(text, id = EXTENSION_ID, file = 'argv.json') {
  return editJson(text, file, (body) => {
    const source = body.trim() ? body : '{}\n';
    const value = parseOrThrow(source, file) || {};
    const list = value['enable-proposed-api'];
    if (Array.isArray(list) && list.includes(id)) return undefined;
    const edits = Array.isArray(list)
      ? modify(source, ['enable-proposed-api', list.length], id, { ...FORMAT, isArrayInsertion: true })
      : modify(source, ['enable-proposed-api'], [id], FORMAT);
    return applyEdits(source, edits);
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

/**
 * Add the PreToolUse, PostToolUse and PostToolUseFailure hooks to Claude
 * Code's settings.json, merging into any existing hooks. If our hook is
 * already there it is left in place, but its command is updated when it
 * differs (for example, the node path it used is gone). Running twice is safe.
 */
function addHooks(text, commands, file = 'settings.json') {
  return editJson(text, file, (body) => {
    let out = body.trim() ? body : '{}\n';
    let changed = false;
    for (const [event, phase, matcher] of HOOK_EVENTS) {
      const command = commands[phase];
      const value = parseOrThrow(out, file) || {};
      const ours = findOurHooks(value, event);
      if (ours.length) {
        const first = ours[0];
        if (first.command !== command) {
          out = applyEdits(out, modify(out, ['hooks', event, first.group, 'hooks', first.hook, 'command'], command, FORMAT));
          changed = true;
        }
        continue;
      }
      const groups = value.hooks && Array.isArray(value.hooks[event]) ? value.hooks[event] : undefined;
      const entry = { matcher, hooks: [{ type: 'command', command }] };
      const edits = groups
        ? modify(out, ['hooks', event, groups.length], entry, { ...FORMAT, isArrayInsertion: true })
        : modify(out, ['hooks', event], [entry], FORMAT);
      out = applyEdits(out, edits);
      changed = true;
    }
    return changed ? out : undefined;
  });
}

/**
 * Remove our hooks. Drops a matcher group if only our hook was in it, and the
 * event if we emptied its list. Everything else, comments included, stays.
 */
function removeHooks(text, file = 'settings.json') {
  if (!text.trim()) return { text, changed: false };
  return editJson(text, file, (body) => {
    parseOrThrow(body, file);
    let out = body;
    let changed = false;
    for (const [event] of HOOK_EVENTS) {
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
    return changed ? out : undefined;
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
  const opts = { insiders: false, dryRun: false, yes: false, vsix: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--insiders') opts.insiders = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--vsix') opts.vsix = argv[++i];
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
};
