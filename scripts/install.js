#!/usr/bin/env node
'use strict';
/*
 * Better Claude Code Review installer. Also the updater: running it over an earlier
 * install leaves the same state as a clean install of this version.
 *
 *   node install.js [--insiders] [--dry-run] [--yes] [--vsix <file>] [--result-file <file>]
 *
 * 1. Works out whether argv.json needs the extension added. Only then does it
 *    check that VS Code is closed (or continue with a warning); not at all
 *    inside VS Code's own terminal, where quitting VS Code would kill it.
 * 2. Installs the extension: code --install-extension <file>.vsix --force
 * 3. Replaces ~/.claude-review/bin/ with this version's hook.js (and
 *    uninstall.js, from a release), and creates ~/.claude-review/store/.
 * 4. Makes enable-proposed-api in VS Code's argv.json list the extension once.
 * 5. Adds or updates the PreToolUse, PostToolUse and PostToolUseFailure hooks
 *    in ~/.claude/settings.json (found by the path of our hook.js).
 * 6. Backs up each file before editing it (<file>.bak).
 * 7. Prints a summary, and whether VS Code needs a full restart (argv.json
 *    changed) or only a window reload.
 *
 * --result-file writes { ok, version, argvChanged, restartNeeded } (or
 * { ok: false, error }) as JSON when done. The extension's "Update now" reads it.
 */
const fs = require('fs');
const path = require('path');
const lib = require('./lib');

const HELP = `Usage: node install.js [options]

  --insiders          Configure VS Code Insiders instead of VS Code
  --dry-run           Print what would change, change nothing
  --yes, -y           Do not ask questions
  --vsix FILE         The extension package (default: the .vsix next to this script)
  --result-file FILE  Write the outcome as JSON to FILE
`;

async function main(opts) {
  const here = __dirname;
  const p = lib.paths(opts.insiders);
  const summary = [];
  const backups = [];
  const dry = opts.dryRun ? '[dry run] ' : '';
  const label = opts.insiders ? 'VS Code Insiders' : 'VS Code';

  const vsix = opts.vsix || fs.readdirSync(here).filter((f) => f.endsWith('.vsix')).map((f) => path.join(here, f)).sort().pop();
  // A release has hook.js and uninstall.js (both bundled) next to install.js; the source tree has hook/hook.js.
  const release = fs.existsSync(path.join(here, 'hook.js'));
  const hookSource = release ? path.join(here, 'hook.js') : path.join(here, '..', 'hook', 'hook.js');
  if (!vsix || !fs.existsSync(vsix)) throw new Error('No .vsix found. Put it next to install.js or pass --vsix <file>.');
  if (!fs.existsSync(hookSource)) throw new Error('hook.js not found next to install.js.');
  const version = lib.vsixVersion(vsix);
  const cli = lib.findCodeCli(opts.insiders);
  if (!cli) throw new Error(`Could not find the ${opts.insiders ? 'code-insiders' : 'code'} command. Install it from VS Code (Shell Command: Install 'code' command in PATH) and run again.`);

  // Work out every config change first, so a broken file stops us before anything is changed.
  // Each file is read again right before it is written (see step 4 and 5), in case it changed meanwhile.
  const node = lib.nodeCommand();
  const commands = { pre: lib.hookCommand(node, p.hookFile, 'pre'), post: lib.hookCommand(node, p.hookFile, 'post') };
  const argvNeeded = lib.addProposedApi(lib.readText(p.argvJson) ?? '', lib.EXTENSION_ID, p.argvJson).changed;
  lib.addHooks(lib.readText(p.claudeSettings) ?? '', commands, p.claudeSettings);

  // 1. VS Code reads argv.json only when it starts. When argv.json does not
  // change (an update), a window reload is enough, so do not ask to quit.
  // Inside VS Code's own terminal, quitting VS Code would kill this installer.
  let closed;
  if (argvNeeded && !opts.dryRun) {
    if (process.env.TERM_PROGRAM === 'vscode') {
      console.log(`Running in a ${label} terminal: not waiting for ${label} to close. Restart it fully when this finishes.`);
      closed = false;
    } else {
      closed = await lib.waitForVsCodeClosed(opts);
    }
  }

  // 2. The extension first: if VS Code refuses it (for example it needs a
  // newer VS Code), nothing else changes and the old hook keeps matching the
  // old extension. --force replaces any installed version; VS Code deletes the
  // old version's folder once no window uses it.
  console.log(`${dry}Installing ${path.basename(vsix)} with ${cli}`);
  if (!opts.dryRun) {
    const res = lib.run(cli, ['--install-extension', vsix, '--force']);
    if (res.status !== 0) throw new Error(`Extension install failed:\n${res.stdout}${res.stderr}`);
  }
  summary.push(`Extension: ${lib.EXTENSION_ID}${version ? ` ${version}` : ''} installed from ${path.basename(vsix)}`);

  // 3. Hook script (and the uninstaller) and store.
  const binFiles = { 'hook.js': hookSource };
  if (release && fs.existsSync(path.join(here, 'uninstall.js'))) binFiles['uninstall.js'] = path.join(here, 'uninstall.js');
  console.log(`${dry}Installing ${Object.keys(binFiles).join(' and ')} in ${p.binDir}`);
  if (!opts.dryRun) {
    fs.mkdirSync(path.join(p.storeDir, 'baselines'), { recursive: true });
    fs.mkdirSync(path.join(p.storeDir, 'events'), { recursive: true });
    const removed = lib.replaceDirFiles(p.binDir, binFiles);
    if (removed.length) console.log(`Removed from an earlier version: ${removed.join(', ')}`);
  }
  summary.push(`Hook script: ${p.hookFile}`);
  if (binFiles['uninstall.js']) summary.push(`Uninstaller: ${path.join(p.binDir, 'uninstall.js')}`);

  // 4. argv.json: allow the extension's proposed APIs.
  const argv = lib.addProposedApi(lib.readText(p.argvJson) ?? '', lib.EXTENSION_ID, p.argvJson);
  if (argv.changed) {
    console.log(`${dry}Adding ${lib.EXTENSION_ID} to enable-proposed-api in ${p.argvJson}`);
    const b = lib.writeWithBackup(p.argvJson, argv.text, opts);
    if (b) backups.push(b);
    summary.push(`argv.json: enable-proposed-api now lists ${lib.EXTENSION_ID} once`);
  } else {
    summary.push('argv.json: already allows the extension, unchanged');
  }

  // 5. Claude Code hooks, user level so they apply in every project.
  const settings = lib.addHooks(lib.readText(p.claudeSettings) ?? '', commands, p.claudeSettings);
  if (settings.changed) {
    console.log(
      `${dry}Adding or updating hooks in ${p.claudeSettings}:\n` +
        lib.HOOK_EVENTS.map(([event, phase, matcher]) => `  ${event} (${matcher}): ${commands[phase]}`).join('\n'),
    );
    const b = lib.writeWithBackup(p.claudeSettings, settings.text, opts);
    if (b) backups.push(b);
    summary.push(
      `Claude Code settings: added or updated the PreToolUse and PostToolUse hooks (matcher ${lib.HOOK_MATCHER}) and the PostToolUseFailure hook (matcher ${lib.FAILURE_MATCHER}).`,
    );
  } else {
    summary.push('Claude Code settings: hooks already up to date, unchanged');
  }

  // 7. Summary.
  console.log(`\n${opts.dryRun ? 'Dry run: nothing was changed. This would do:' : 'Done.'}`);
  for (const s of summary) console.log(`  - ${s}`);
  if (backups.length) {
    console.log('Backups:');
    for (const b of backups) console.log(`  - ${b}`);
  }
  if (!opts.dryRun) {
    console.log('');
    if (argv.changed) {
      if (closed) console.log(`Start ${label}.`);
      else console.log(`Full restart needed: argv.json changed. Quit ${label} fully (every window), then open it again. A window reload is not enough.`);
      console.log('Then run "Claude Review: Show Diagnostics" to check that proposed APIs are enabled.');
    } else {
      console.log(`No full restart needed. Reload each open ${label} window (Command Palette: "Developer: Reload Window") to start the new version.`);
    }
  }
  return { ok: true, version, argvChanged: argv.changed, restartNeeded: argv.changed };
}

function writeResult(file, result) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(result)}\n`);
  } catch (err) {
    console.error(`Could not write ${file}: ${err.message}`);
  }
}

let opts = { resultFile: undefined };
Promise.resolve()
  .then(() => {
    opts = lib.parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(HELP);
      return undefined;
    }
    return main(opts);
  })
  .then((result) => {
    if (result && !opts.dryRun) writeResult(opts.resultFile, result);
  })
  .catch((err) => {
    console.error(`Install failed: ${err.message}`);
    writeResult(opts.resultFile, { ok: false, error: err.message });
    process.exit(1);
  });
