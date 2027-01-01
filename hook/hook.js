#!/usr/bin/env node
/*
 * Better Claude Code Review hook.
 *
 * Claude Code runs this before (`pre`) and after (`post`) each Edit, MultiEdit
 * or Write tool call. It snapshots a file the first time Claude edits it and
 * records when each edit starts and ends, so the VS Code extension can show
 * Claude's changes for review.
 *
 * For Bash and PowerShell calls it snapshots the whole Git working tree
 * before and after the command, with a private index and object folder, and
 * records every file the command changed the same way (see "Bash" below).
 *
 * Rules: Node standard library only; never block or fail Claude's edit; every
 * error goes to ~/.claude-review/hook.log; always exit 0 with no output; write
 * every store file atomically (temp file in the same folder, then rename).
 *
 * Store layout (key = SHA-256 of the file's absolute real path):
 *   store/baselines/<key>.json               { path, existed, content, createdAt, sessionId }
 *   store/events/<timestamp>-<key>-<phase>.json  { path, phase, sessionId, contentHash, contentHashNormalized, ts, tool }
 *   store/events/<timestamp>-<id>-bash-pre.json  { kind, repoRoot, toolUseId, sessionId, ts }
 *   store/events/<timestamp>-<id>-bash-post.json { kind, repoRoot, toolUseId, ts }
 *   store/events/<timestamp>-<id>-bash-too-many.json { kind, repoRoot, toolUseId, count, command, ts }
 *   store/bash/<id>/   state.json, index, objects/: one Bash call in progress
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 2 * 1024 * 1024;

function reviewHome() {
  return process.env.CLAUDE_REVIEW_HOME || path.join(os.homedir(), '.claude-review');
}

function storeDir() {
  return path.join(reviewHome(), 'store');
}

function log(message) {
  try {
    const file = path.join(reviewHome(), 'hook.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Keep the log from growing without bound.
    try {
      if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.1');
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* nowhere left to report */
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The key for a file: SHA-256 of its absolute real path. Must match the extension's keyForPath. */
function keyForPath(absPath) {
  return sha256(absPath);
}

/**
 * Resolve to an absolute, real path. The file may not exist yet (Write creates
 * it), so resolve the nearest existing ancestor and append the rest. A
 * symlink whose target does not exist yet is followed by hand, so the key at
 * pre time matches the key once the target exists. A lower-case Windows drive
 * letter is upper-cased, as realpath does. Must match realPath in src/store/store.ts.
 */
function realPath(filePath, cwd) {
  const abs = path.resolve(cwd || process.cwd(), filePath);
  const tail = [];
  let current = abs;
  let hops = 0;
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return upperDrive(tail.length ? path.join(real, ...tail.slice().reverse()) : real);
    } catch {
      let link = null;
      try {
        if (fs.lstatSync(current).isSymbolicLink()) link = fs.readlinkSync(current);
      } catch {
        link = null;
      }
      if (link !== null && hops++ < 40) {
        current = path.resolve(path.dirname(current), link);
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return upperDrive(abs);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function upperDrive(p) {
  return /^[a-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
}

/**
 * Read a file as reviewable text. Returns { existed: false } when it does not
 * exist, { skip: reason } when it is binary, not UTF-8 or too large, and
 * { existed: true, content } otherwise. A UTF-8 byte order mark is dropped,
 * matching what VS Code shows as the document text.
 */
function readReviewable(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    // ENOTDIR: a folder on the path is now a file.
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { existed: false, content: null };
    throw err;
  }
  if (!stat.isFile()) return { skip: 'not a regular file' };
  if (stat.size > MAX_BYTES) return { skip: `larger than 2 MB (${stat.size} bytes)` };
  const checked = reviewableText(fs.readFileSync(file));
  return checked.skip ? checked : { existed: true, content: checked.content };
}

/**
 * The checks readReviewable applies, on bytes already in memory: at most 2 MB,
 * no NUL bytes, valid UTF-8, BOM dropped. Returns { skip: reason } or
 * { content }. Must match reviewableText in src/store/store.ts.
 */
function reviewableText(bytes) {
  if (bytes.length > MAX_BYTES) return { skip: `larger than 2 MB (${bytes.length} bytes)` };
  if (bytes.includes(0)) return { skip: 'binary (contains NUL bytes)' };
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { skip: 'not valid UTF-8' };
  }
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  return { content };
}

function tempName(file) {
  return path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tempName(file);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * Write `file` only if it does not exist, without a race: two hooks running
 * at once (parallel tool calls) can reach the same file, and the first one
 * must win. A hard link fails if the target exists. Returns true if written.
 */
function writeIfAbsent(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tempName(file);
  fs.writeFileSync(tmp, data);
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    // A file system without hard links: fall back to check, then rename.
    if (fs.existsSync(file)) return false;
    fs.renameSync(tmp, file);
    return true;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* renamed, or already gone */
    }
  }
}

/** Write a file's baseline unless it already has one. Returns true if written. */
function writeBaselineIfAbsent(dir, key, record) {
  return writeIfAbsent(path.join(dir, 'baselines', `${key}.json`), JSON.stringify(record));
}

/**
 * A sortable timestamp: milliseconds since the epoch (13 digits), a dot, then
 * microseconds within that millisecond (3 digits). Taken from one epoch-based
 * clock so the two parts never disagree and later events always sort later.
 */
function timestamp() {
  const { performance } = require('perf_hooks');
  const us = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  const ms = Math.floor(us / 1000);
  return `${String(ms).padStart(13, '0')}.${String(us % 1000).padStart(3, '0')}`;
}

/** Event file name: <timestamp>-<id>-<suffix>.json, where suffix is the phase or the Bash event kind. */
function writeEvent(dir, id, suffix, event) {
  const ts = timestamp();
  writeAtomic(path.join(dir, 'events', `${ts}-${id}-${suffix}.json`), JSON.stringify({ ...event, ts }));
}

/** Write the post event for one file, with hashes of its content now (null hashes if it is gone). */
function writePostEvent(dir, file, sessionId, tool, phase = 'post') {
  const read = readReviewable(file);
  if (read.skip) {
    log(`skip ${phase} ${file}: ${read.skip}`);
    return false;
  }
  const contentHash = read.existed ? sha256(read.content) : null;
  // VS Code normalises mixed line endings when it loads a file, so also hash
  // the text with every line ending as "\n" for the extension to compare.
  const contentHashNormalized = read.existed ? sha256(read.content.replace(/\r\n?/g, '\n')) : null;
  writeEvent(dir, keyForPath(file), 'post', { path: file, phase: 'post', sessionId, tool, contentHash, contentHashNormalized });
  return true;
}

function handle(phase, input) {
  const tool = (input && input.tool_name) || null;
  if (BASH_TOOLS.has(tool)) {
    if (phase === 'pre') bashPre(input, tool);
    else bashPost(input, tool);
    return;
  }

  const toolInput = input && input.tool_input;
  const rawPath = toolInput && (toolInput.file_path || toolInput.notebook_path);
  if (!rawPath || typeof rawPath !== 'string') return;
  if (/\.ipynb$/i.test(rawPath)) return; // notebooks are out of scope

  const file = realPath(rawPath, input.cwd);
  const key = keyForPath(file);
  const dir = storeDir();
  const sessionId = input.session_id || null;

  if (phase === 'pre') {
    const read = readReviewable(file);
    if (read.skip) {
      log(`skip ${phase} ${file}: ${read.skip}`);
      return;
    }
    writeBaselineIfAbsent(dir, key, {
      path: file,
      existed: read.existed,
      content: read.existed ? read.content : null,
      createdAt: new Date().toISOString(),
      sessionId,
    });
    writeEvent(dir, key, 'pre', { path: file, phase: 'pre', sessionId, tool });
  } else {
    writePostEvent(dir, file, sessionId, tool, phase);
  }
}

// -----------------------------------------------------------------------------
// Bash
//
// Before a Bash (or PowerShell) command, every non-ignored file in the Git
// working tree is snapshotted into a tree object; after it, again. The trees
// are compared, and each changed file gets a baseline (its content before the
// command, unless it already has one) and a post event, exactly as for an
// Edit. Git runs with a private index (a copy of the user's) and a private
// object folder under store/bash/<id>/, so nothing in the user's repository
// is written. The folder is deleted after the post hook.

const BASH_TOOLS = new Set(['Bash', 'PowerShell']);
const GIT_TIMEOUT_MS = 10000;
/** store/bash/<id>/ folders older than this belong to calls whose post hook never ran. */
const STALE_BASH_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BASH_CONFIG = { enabled: true, maxFiles: 100 };
/** Settings that keep Git from writing anywhere but the private folder, and from refusing a snapshot. */
function gitOptions() {
  return [
    '-c', 'core.fsmonitor=false', // no daemon, no fsmonitor data in the index
    '-c', 'core.splitIndex=false', // never write a shared index file into .git
    '-c', 'core.safecrlf=false', // never refuse to add a file over line endings
    // No Git hooks: post-index-change runs on every index write, even a private one.
    '-c', `core.hooksPath=${path.join(reviewHome(), 'no-git-hooks')}`,
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
  ];
}

/** The Bash settings the extension copies from VS Code into <reviewHome>/config.json. */
function readBashConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(reviewHome(), 'config.json'), 'utf8'));
    const bash = (raw && raw.bash) || {};
    return {
      enabled: typeof bash.enabled === 'boolean' ? bash.enabled : DEFAULT_BASH_CONFIG.enabled,
      maxFiles: Number.isInteger(bash.maxFiles) && bash.maxFiles >= 1 ? bash.maxFiles : DEFAULT_BASH_CONFIG.maxFiles,
    };
  } catch {
    return { ...DEFAULT_BASH_CONFIG };
  }
}

/** The tool_use_id made safe as a folder and file name part. */
function safeId(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, '_');
}

function bashDir(id) {
  return path.join(storeDir(), 'bash', id);
}

/** The environment for Git, without anything from the caller that points Git somewhere else. */
function gitEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR'].includes(upper)) {
      delete env[name];
    }
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  // In a partial clone, fail on a missing object rather than fetch it.
  env.GIT_NO_LAZY_FETCH = '1';
  return { ...env, ...extra };
}

/** The environment for a snapshot: private index and object folder, the repo's objects readable as an alternate. */
function snapshotEnv(work, objectsDir) {
  return gitEnv({
    GIT_INDEX_FILE: path.join(work, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(work, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternatePath(objectsDir),
  });
}

/** One entry of GIT_ALTERNATE_OBJECT_DIRECTORIES, quoted if it contains the list separator. */
function alternatePath(dir) {
  const sep = process.platform === 'win32' ? ';' : ':';
  if (!dir.includes(sep) && !dir.startsWith('"')) return dir;
  const p = process.platform === 'win32' ? dir.split('\\').join('/') : dir;
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Run Git in `opts.dir` without a shell. Throws on failure or after 10 s.
 * The process itself starts in the review home, not in the repository: on
 * Windows a bare "git" is looked up in the current directory before PATH, so
 * a git.exe inside the repository would run.
 */
function git(args, opts) {
  const home = reviewHome();
  fs.mkdirSync(home, { recursive: true });
  return execFileSync('git', ['-C', opts.dir, ...gitOptions(), ...args], {
    cwd: home,
    env: opts.env,
    input: opts.input,
    encoding: opts.encoding || 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function gitError(err) {
  const stderr = err && err.stderr ? String(err.stderr).trim() : '';
  if (err && err.code === 'ETIMEDOUT') return 'timed out';
  if (err && err.code === 'ENOENT') return 'git not found on PATH';
  return stderr || (err && err.message) || String(err);
}

/**
 * Stage every non-ignored file into the private index and write it as a tree.
 * Returns the tree ID. A file Git cannot read (no permission, a nested
 * repository with no commit) keeps its old entry instead of failing the whole
 * snapshot: with --ignore-errors, `git add` then exits 1. The review home is
 * left out when it is inside the repository.
 */
function snapshotTree(repoRoot, env, id) {
  const args = ['add', '-A', '--ignore-errors', '--', '.'];
  const home = relativeInside(repoRoot, realPath(reviewHome()));
  if (home !== null) args.push(`:(exclude,literal)${home}`);
  try {
    git(args, { dir: repoRoot, env });
  } catch (err) {
    if (!err || err.status !== 1) throw err;
    log(`bash ${id}: some files could not be read: ${gitError(err).split('\n')[0]}`);
  }
  return git(['write-tree'], { dir: repoRoot, env }).trim();
}

/** `child` relative to `parent` with "/" separators, or null if it is not inside it. */
function relativeInside(parent, child) {
  const rel = path.relative(parent, child);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** Same path, ignoring case where the file system usually does, and Unicode normalisation. */
function samePath(a, b) {
  const norm = (p) => {
    const n = path.resolve(p).normalize('NFC');
    return process.platform === 'darwin' || process.platform === 'win32' ? n.toLowerCase() : n;
  };
  return norm(a) === norm(b);
}

/** Delete store/bash/<id>/ folders left by calls whose post hook never ran (interrupted, or Esc). */
function cleanStaleBashDirs() {
  const root = path.join(storeDir(), 'bash');
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (now - fs.statSync(dir).mtimeMs > STALE_BASH_MS) {
        fs.rmSync(dir, { recursive: true, force: true });
        log(`bash: deleted stale snapshot folder ${name}`);
      }
    } catch {
      /* gone already */
    }
  }
}

function bashPre(input, tool) {
  const started = Date.now();
  const toolInput = input.tool_input || {};
  if (!input.tool_use_id) {
    log(`bash pre: no tool_use_id; ${tool} call not captured`);
    return;
  }
  const id = safeId(input.tool_use_id);
  cleanStaleBashDirs();
  const config = readBashConfig();
  if (!config.enabled) return;
  if (toolInput.run_in_background === true) {
    log(`bash ${id} pre: run_in_background; not captured`);
    return;
  }

  // The repository, the user's index and the object folder (the last two can
  // be elsewhere in a worktree). --git-path is relative to the directory Git
  // ran in, which is the physical one.
  const cwd = realPath(input.cwd || process.cwd());
  let repoRoot;
  let userIndex;
  let objectsDir;
  try {
    const out = git(['rev-parse', '--show-toplevel', '--git-path', 'index', '--git-path', 'objects'], { dir: cwd, env: gitEnv() });
    const [top, index, objects] = out.split(/\r?\n/);
    if (!top || !index || !objects) throw new Error(`unexpected rev-parse output ${JSON.stringify(out)}`);
    repoRoot = path.resolve(top);
    userIndex = path.resolve(cwd, index);
    objectsDir = path.resolve(cwd, objects);
  } catch (err) {
    const why = gitError(err).split('\n')[0];
    log(`bash ${id} pre: ${err && err.code === 'ENOENT' ? why : `${cwd} is not in a Git work tree`}; not captured (${why})`);
    return;
  }

  const work = bashDir(id);
  try {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(path.join(work, 'objects'), { recursive: true });
    // Copy the user's index so Git can skip files whose size and time match
    // it. Keep its modification time: Git re-reads an entry only when it is
    // not older than the index file ("racily clean"), so a fresh time would
    // make Git trust an entry changed in the same second as the index.
    let st = null;
    try {
      st = fs.statSync(userIndex);
    } catch {
      st = null; // no index yet: a repo with no commits and nothing staged
    }
    if (st) {
      fs.copyFileSync(userIndex, path.join(work, 'index'));
      fs.utimesSync(path.join(work, 'index'), st.atime, st.mtime);
    }
    const env = snapshotEnv(work, objectsDir);
    const t0 = Date.now();
    const beforeTree = snapshotTree(repoRoot, env, id);
    const snapshotMs = Date.now() - t0;
    writeAtomic(
      path.join(work, 'state.json'),
      JSON.stringify({
        repoRoot,
        objectsDir,
        beforeTree,
        sessionId: input.session_id || null,
        command: typeof toolInput.command === 'string' ? toolInput.command : null,
        maxFiles: config.maxFiles,
        // Before the snapshot: a file whose inode changed before this was not created by the command.
        startedAt: started,
        createdAt: new Date().toISOString(),
      }),
    );
    writeEvent(storeDir(), id, 'bash-pre', { kind: 'bash-pre', repoRoot, toolUseId: input.tool_use_id, sessionId: input.session_id || null });
    log(`bash ${id} pre: snapshot ${snapshotMs} ms${st ? '' : ' (no index to start from)'}, total ${Date.now() - started} ms, repo ${repoRoot}`);
  } catch (err) {
    fs.rmSync(work, { recursive: true, force: true });
    log(`bash ${id} pre: snapshot failed after ${Date.now() - started} ms; not captured: ${gitError(err)}`);
  }
}

/** `git diff-tree -r -z --raw` output as [{ oldMode, newMode, status, path }]. */
function parseDiffTree(out) {
  const parts = out.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    if (!meta.startsWith(':')) break;
    const [oldMode, newMode, , , status] = meta.slice(1).split(' ');
    changes.push({ oldMode, newMode, status: status.charAt(0), path: parts[i + 1] });
  }
  return changes;
}

/** The paths among `paths` that have a Git filter attribute (Git LFS, nbstripout, git-crypt...). */
function filteredPaths(repoRoot, env, paths) {
  if (paths.length === 0) return new Set();
  const out = git(['check-attr', '-z', '--stdin', 'filter'], { dir: repoRoot, env, input: paths.join('\0') + '\0' });
  const parts = out.split('\0');
  const filtered = new Set();
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const value = parts[i + 2];
    if (value !== 'unspecified' && value !== 'unset') filtered.add(parts[i]);
  }
  return filtered;
}

/**
 * The content of `relPath` in `tree` as it was on disk, or { skip }. Git's
 * checkout conversion (`--filters`) cannot know the file's real line endings:
 * with core.autocrlf, a file that was LF on disk comes back CRLF. When a
 * conversion was applied, take the form whose line endings match the file
 * after the command (if it still exists).
 */
function contentBefore(state, env, tree, relPath, after) {
  let bytes = git(['cat-file', '--filters', `${tree}:${relPath}`], { dir: state.repoRoot, env, encoding: 'buffer' });
  if (bytes.includes('\r\n') && after && after.existed) {
    const plain = git(['cat-file', 'blob', `${tree}:${relPath}`], { dir: state.repoRoot, env, encoding: 'buffer' });
    if (!plain.equals(bytes) && !after.content.includes('\r\n')) bytes = plain;
  }
  return reviewableText(bytes);
}

function bashPost(input, tool) {
  if (!input.tool_use_id) return;
  const id = safeId(input.tool_use_id);
  const work = bashDir(id);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(work, 'state.json'), 'utf8'));
  } catch {
    return; // the pre hook skipped this call
  }
  const started = Date.now();
  const dir = storeDir();
  const sessionId = input.session_id || state.sessionId || null;
  try {
    const response = input.tool_response;
    if (response && typeof response === 'object' && response.backgroundTaskId) {
      // The command hit its timeout and Claude Code moved it to the background.
      log(`bash ${id} post: the command is still running in the background; later changes are not captured`);
    }
    const env = snapshotEnv(work, state.objectsDir);
    const t0 = Date.now();
    // Reuse the pre snapshot's index in place: it lists every non-ignored file
    // with verified size and time, so Git re-reads only what changed since.
    const afterTree = snapshotTree(state.repoRoot, env, id);
    const snapshotMs = Date.now() - t0;
    const changes =
      afterTree === state.beforeTree
        ? []
        : parseDiffTree(git(['diff-tree', '-r', '-z', '--no-renames', '--raw', state.beforeTree, afterTree], { dir: state.repoRoot, env }));
    const home = realPath(reviewHome());
    let candidates = changes.filter((c) => {
      const special = [c.oldMode, c.newMode].some((m) => m === '120000' || m === '160000');
      if (special) log(`bash ${id} post: skip ${c.path}: symlink or submodule`);
      const joined = path.join(state.repoRoot, c.path);
      // A folder replaced by a symlink: the path now leads somewhere else.
      const elsewhere = !special && !samePath(realPath(joined), joined);
      if (elsewhere) log(`bash ${id} post: skip ${c.path}: a folder on its path is now a symlink`);
      const ours = relativeInside(home, joined) !== null;
      return !special && !elsewhere && !ours;
    });
    const filtered = filteredPaths(state.repoRoot, env, candidates.map((c) => c.path));
    candidates = candidates.filter((c) => {
      if (filtered.has(c.path)) log(`bash ${id} post: skip ${c.path}: has a Git filter attribute`);
      return !filtered.has(c.path);
    });

    const maxFiles = Number.isInteger(state.maxFiles) && state.maxFiles >= 1 ? state.maxFiles : DEFAULT_BASH_CONFIG.maxFiles;
    const tooMany = candidates.length > maxFiles;
    if (tooMany) {
      writeEvent(dir, id, 'bash-too-many', {
        kind: 'bash-too-many',
        repoRoot: state.repoRoot,
        toolUseId: input.tool_use_id,
        count: candidates.length,
        command: state.command,
      });
      log(`bash ${id} post: ${candidates.length} files changed (more than ${maxFiles}); only files already under review are updated`);
    }

    let captured = 0;
    for (const c of candidates) {
      try {
        const file = realPath(path.join(state.repoRoot, c.path));
        const key = keyForPath(file);
        const hasBaseline = fs.existsSync(path.join(dir, 'baselines', `${key}.json`));
        if (!hasBaseline) {
          if (tooMany) continue;
          const after = readReviewable(file);
          if (after.skip) {
            log(`bash ${id} post: skip ${c.path}: ${after.skip}`);
            continue;
          }
          let record;
          if (c.status === 'A') {
            // Not in the pre snapshot, but maybe there all along: a file the
            // command stopped ignoring (it changed .gitignore, or checked out
            // another branch). Its inode was last changed before the command
            // started, so the command did not create it. Writing, creating
            // and renaming all change the inode time (ctime).
            const ctime = fs.statSync(file).ctimeMs;
            if (Number.isFinite(state.startedAt) && ctime < state.startedAt) {
              log(`bash ${id} post: skip ${c.path}: it existed before the command (it was ignored)`);
              continue;
            }
            record = { existed: false, content: null };
          } else {
            const before = contentBefore(state, env, state.beforeTree, c.path, after);
            if (before.skip) {
              log(`bash ${id} post: skip ${c.path}: before the command it was ${before.skip}`);
              continue;
            }
            record = { existed: true, content: before.content };
          }
          writeBaselineIfAbsent(dir, key, { path: file, ...record, createdAt: new Date().toISOString(), sessionId });
        }
        if (writePostEvent(dir, file, sessionId, tool)) captured++;
      } catch (err) {
        log(`bash ${id} post: skip ${c.path}: ${gitError(err)}`);
      }
    }
    log(
      `bash ${id} post: snapshot ${snapshotMs} ms, ${changes.length} changed, ${captured} captured, total ${Date.now() - started} ms, repo ${state.repoRoot}`,
    );
  } catch (err) {
    log(`bash ${id} post: failed after ${Date.now() - started} ms; not captured: ${gitError(err)}`);
  } finally {
    try {
      writeEvent(dir, id, 'bash-post', { kind: 'bash-post', repoRoot: state.repoRoot, toolUseId: input.tool_use_id });
    } catch (err) {
      log(`bash ${id} post: could not write the bash-post event: ${err && err.message}`);
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const STDIN_IDLE_LIMIT_MS = 5000;

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read all of stdin. If the runtime hands us a non-blocking pipe, reads can
 * fail with EAGAIN before the data arrives, so wait and retry rather than give
 * up (giving up would silently skip the snapshot). Stop after 5 s with no data.
 */
function readStdin() {
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  let idle = 0;
  for (;;) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err && err.code === 'EAGAIN') {
        if (idle >= STDIN_IDLE_LIMIT_MS) {
          log(`stdin: no data for ${STDIN_IDLE_LIMIT_MS} ms; read ${chunks.reduce((a, c) => a + c.length, 0)} bytes`);
          break;
        }
        sleepMs(5);
        idle += 5;
        continue;
      }
      if (err && err.code === 'EOF') break;
      throw err;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    idle = 0;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function main() {
  const phase = process.argv[2];
  try {
    if (phase !== 'pre' && phase !== 'post') {
      log(`unknown phase ${JSON.stringify(phase)}`);
      return;
    }
    const raw = readStdin();
    if (!raw.trim()) return;
    handle(phase, JSON.parse(raw));
  } catch (err) {
    log(`error in ${phase}: ${err && err.stack ? err.stack : err}`);
  }
}

if (require.main === module) {
  main();
  process.exitCode = 0;
}

module.exports = { keyForPath, realPath, readReviewable, reviewableText, sha256, handle, timestamp };
