#!/usr/bin/env node
/*
 * Claude Edit Review hook.
 *
 * Claude Code runs this before (`pre`) and after (`post`) each Edit, MultiEdit
 * or Write tool call. It snapshots a file the first time Claude edits it and
 * records when each edit starts and ends, so the VS Code extension can show
 * Claude's changes for review.
 *
 * Rules: Node standard library only; never block or fail Claude's edit; every
 * error goes to ~/.claude-review/hook.log; always exit 0 with no output; write
 * every store file atomically (temp file in the same folder, then rename).
 *
 * Store layout (key = SHA-256 of the file's absolute real path):
 *   store/baselines/<key>.json               { path, existed, content, createdAt, sessionId }
 *   store/events/<timestamp>-<key>-<phase>.json  { path, phase, sessionId, contentHash, contentHashNormalized, ts, tool }
 */
'use strict';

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
    if (err && err.code === 'ENOENT') return { existed: false, content: null };
    throw err;
  }
  if (!stat.isFile()) return { skip: 'not a regular file' };
  if (stat.size > MAX_BYTES) return { skip: `larger than 2 MB (${stat.size} bytes)` };
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0)) return { skip: 'binary (contains NUL bytes)' };
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { skip: 'not valid UTF-8' };
  }
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  return { existed: true, content };
}

function writeAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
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

function writeEvent(dir, key, event) {
  const ts = timestamp();
  writeAtomic(path.join(dir, 'events', `${ts}-${key}-${event.phase}.json`), JSON.stringify({ ...event, ts }));
}

function handle(phase, input) {
  const toolInput = input && input.tool_input;
  const rawPath = toolInput && (toolInput.file_path || toolInput.notebook_path);
  if (!rawPath || typeof rawPath !== 'string') return;
  if (/\.ipynb$/i.test(rawPath)) return; // notebooks are out of scope

  const file = realPath(rawPath, input.cwd);
  const key = keyForPath(file);
  const dir = storeDir();
  const sessionId = input.session_id || null;
  const tool = input.tool_name || null;

  const read = readReviewable(file);
  if (read.skip) {
    log(`skip ${phase} ${file}: ${read.skip}`);
    return;
  }

  if (phase === 'pre') {
    const baselineFile = path.join(dir, 'baselines', `${key}.json`);
    if (!fs.existsSync(baselineFile)) {
      writeAtomic(
        baselineFile,
        JSON.stringify({
          path: file,
          existed: read.existed,
          content: read.existed ? read.content : null,
          createdAt: new Date().toISOString(),
          sessionId,
        }),
      );
    }
    writeEvent(dir, key, { path: file, phase: 'pre', sessionId, tool });
  } else {
    const contentHash = read.existed ? sha256(read.content) : null;
    // VS Code normalises mixed line endings when it loads a file, so also hash
    // the text with every line ending as "\n" for the extension to compare.
    const contentHashNormalized = read.existed ? sha256(read.content.replace(/\r\n?/g, '\n')) : null;
    writeEvent(dir, key, { path: file, phase: 'post', sessionId, tool, contentHash, contentHashNormalized });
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

module.exports = { keyForPath, realPath, readReviewable, sha256, handle, timestamp };
