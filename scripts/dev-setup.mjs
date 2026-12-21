// Runs before each F5 launch (the preLaunchTask in .vscode/tasks.json) and
// gets the test folder named in .env ready for Claude Code:
//   1. stops if .env does not name a test folder
//   2. creates the folder if it does not exist
//   3. runs `git init` there if it is not in a Git repository
//   4. writes the current hook entries into its .claude/settings.local.json,
//      pointing at hook/hook.js in this repository
// It never touches ~/.claude/settings.json or this repository.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const lib = require('./lib.js');
const { applyEdits, modify, parse, printParseErrorCode } = require('jsonc-parser');

const KEY = 'CLAUDE_REVIEW_TEST_FOLDER';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Tests point this at a temp file.
const envFile = process.env.CLAUDE_REVIEW_DEV_ENV || path.join(root, '.env');
const hookFile = path.join(root, 'hook', 'hook.js');
const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } };

function fail(message) {
  console.error(`\nF5 setup stopped: ${message}\n`);
  process.exit(1);
}

/** KEY=value lines; # comments, `export ` and surrounding quotes allowed. */
function readEnv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** The real path of `p`, resolving symlinks in the part of it that exists. */
function realPathLoose(p) {
  const rest = [];
  let cur = p;
  while (!fs.existsSync(cur)) {
    rest.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  return path.join(fs.realpathSync(cur), ...rest);
}

function fold(p) {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;
}

/** True if `child` is `parent` or inside it. */
function within(parent, child) {
  const a = fold(parent);
  const b = fold(child);
  return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

function gitEnv() {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) delete env[k];
  return env;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// 1. The test folder from .env.
const raw = readEnv(envFile)[KEY];
if (!raw) {
  fail(`no test folder is set. Copy .env.example to .env and set ${KEY} to a folder outside this repository for Claude Code to work in.`);
}
const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? path.join(os.homedir(), raw.slice(1)) : raw;
const folder = realPathLoose(path.resolve(root, expanded));
const repo = fs.realpathSync(root);
if (within(repo, folder) || within(folder, repo)) {
  fail(`${KEY} (${folder}) must be outside this repository, and must not contain it.`);
}
if (fold(folder) === fold(fs.realpathSync(os.homedir())) || path.parse(folder).root === folder) {
  fail(`${KEY} (${folder}) is your home folder or a drive root. Pick a folder of its own.`);
}

// 2. Create it.
if (!fs.existsSync(folder)) {
  fs.mkdirSync(folder, { recursive: true });
  console.log(`Created ${folder}`);
} else if (!fs.statSync(folder).isDirectory()) {
  fail(`${KEY} (${folder}) is a file, not a folder.`);
}

// 3. Git repository (terminal command capture needs one).
let inRepo = true;
try {
  git(['rev-parse', '--show-toplevel'], folder);
} catch (e) {
  if (e.code === 'ENOENT') fail('git was not found on PATH.');
  inRepo = false;
}
if (!inRepo) {
  try {
    git(['init', '--quiet'], folder);
  } catch (e) {
    fail(`git init failed in ${folder}: ${String(e.stderr || e.message).trim()}`);
  }
  console.log(`Ran git init in ${folder}`);
}

// 4. Hooks in .claude/settings.local.json. Only the "hooks" key is replaced; other settings stay.
const hooks = {};
for (const [event, phase, matcher] of lib.HOOK_EVENTS) {
  hooks[event] = [{ matcher, hooks: [{ type: 'command', command: lib.hookCommand(process.execPath, hookFile, phase) }] }];
}
const settingsFile = path.join(folder, '.claude', 'settings.local.json');
let text = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '';
const bom = text.startsWith('\ufeff') ? '\ufeff' : '';
text = text.slice(bom.length);
let current;
if (text.trim()) {
  const errors = [];
  current = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) fail(`${settingsFile} is not valid JSON (${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}). Fix or delete it.`);
  if (!current || typeof current !== 'object' || Array.isArray(current)) fail(`${settingsFile} is not a JSON object. Fix or delete it.`);
}
if (current && JSON.stringify(current.hooks) === JSON.stringify(hooks)) {
  console.log(`Hooks up to date in ${settingsFile}`);
} else {
  const next = current ? applyEdits(text, modify(text, ['hooks'], hooks, FORMAT)) : `${JSON.stringify({ hooks }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, bom + next);
  console.log(`Wrote hooks to ${settingsFile}. Start a new Claude Code session in the test folder so it uses them.`);
}
console.log(`Test folder ready: ${folder}`);
