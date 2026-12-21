#!/usr/bin/env node
'use strict';
/*
 * Claude Edit Review installer.
 *
 *   node install.js [--insiders] [--dry-run] [--yes] [--vsix <file>]
 *
 * 1. Checks that VS Code is closed (or continues with a warning).
 * 2. Copies hook.js to ~/.claude-review/bin/ and creates ~/.claude-review/store/.
 * 3. Installs the extension: code --install-extension <file>.vsix --force
 * 4. Adds the extension to enable-proposed-api in VS Code's argv.json.
 * 5. Adds the PreToolUse, PostToolUse and PostToolUseFailure hooks to ~/.claude/settings.json.
 * 6. Backs up each file before editing it (<file>.bak).
 * 7. Prints a summary.
 */
const fs = require('fs');
const path = require('path');
const lib = require('./lib');

const HELP = `Usage: node install.js [options]

  --insiders   Configure VS Code Insiders instead of VS Code
  --dry-run    Print what would change, change nothing
  --yes, -y    Do not ask questions
  --vsix FILE  The extension package (default: the .vsix next to this script)
`;

async function main() {
  const opts = lib.parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const here = __dirname;
  const p = lib.paths(opts.insiders);
  const summary = [];
  const backups = [];
  const dry = opts.dryRun ? '[dry run] ' : '';

  const vsix = opts.vsix || fs.readdirSync(here).filter((f) => f.endsWith('.vsix')).map((f) => path.join(here, f)).sort().pop();
  const hookSource = [path.join(here, 'hook.js'), path.join(here, '..', 'hook', 'hook.js')].find((f) => fs.existsSync(f));
  if (!vsix || !fs.existsSync(vsix)) throw new Error('No .vsix found. Put it next to install.js or pass --vsix <file>.');
  if (!hookSource) throw new Error('hook.js not found next to install.js.');

  // 1. VS Code must be closed for argv.json changes to take effect cleanly.
  const closed = opts.dryRun ? true : await lib.waitForVsCodeClosed(opts);

  // 2. Hook script and store.
  console.log(`${dry}Copying hook.js to ${p.hookFile}`);
  if (!opts.dryRun) {
    fs.mkdirSync(p.binDir, { recursive: true });
    fs.mkdirSync(path.join(p.storeDir, 'baselines'), { recursive: true });
    fs.mkdirSync(path.join(p.storeDir, 'events'), { recursive: true });
    fs.copyFileSync(hookSource, p.hookFile);
  }
  summary.push(`Hook script: ${p.hookFile}`);

  // 3. The extension.
  const cli = lib.findCodeCli(opts.insiders);
  if (!cli) throw new Error(`Could not find the ${opts.insiders ? 'code-insiders' : 'code'} command. Install it from VS Code (Shell Command: Install 'code' command in PATH) and run again.`);
  console.log(`${dry}Installing ${path.basename(vsix)} with ${cli}`);
  if (!opts.dryRun) {
    const res = lib.run(cli, ['--install-extension', vsix, '--force']);
    if (res.status !== 0) throw new Error(`Extension install failed:\n${res.stdout}${res.stderr}`);
  }
  summary.push(`Extension: ${lib.EXTENSION_ID} installed from ${path.basename(vsix)}`);

  // 4. argv.json: allow the extension's proposed APIs.
  const argvText = lib.readText(p.argvJson) ?? '';
  const argv = lib.addProposedApi(argvText, lib.EXTENSION_ID, p.argvJson);
  if (argv.changed) {
    console.log(`${dry}Adding ${lib.EXTENSION_ID} to enable-proposed-api in ${p.argvJson}`);
    const b = lib.writeWithBackup(p.argvJson, argv.text, opts);
    if (b) backups.push(b);
    summary.push(`argv.json: added ${lib.EXTENSION_ID} to enable-proposed-api`);
  } else {
    summary.push('argv.json: already allows the extension, unchanged');
  }

  // 5. Claude Code hooks, user level so they apply in every project.
  const node = lib.nodeCommand();
  const commands = { pre: lib.hookCommand(node, p.hookFile, 'pre'), post: lib.hookCommand(node, p.hookFile, 'post') };
  const settingsText = lib.readText(p.claudeSettings) ?? '';
  const settings = lib.addHooks(settingsText, commands, p.claudeSettings);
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
    summary.push('Claude Code settings: hooks already present, unchanged');
  }

  // 7. Summary.
  console.log(`\n${opts.dryRun ? 'Dry run: nothing was changed. This would do:' : 'Done.'}`);
  for (const s of summary) console.log(`  - ${s}`);
  if (backups.length) {
    console.log('Backups:');
    for (const b of backups) console.log(`  - ${b}`);
  }
  if (!opts.dryRun) {
    console.log(`\nRestart VS Code fully${closed ? '' : ' (quit every window, then open it again)'}.`);
    console.log('Then run "Claude Review: Show Diagnostics" to check that proposed APIs are enabled.');
  }
}

main().catch((err) => {
  console.error(`Install failed: ${err.message}`);
  process.exit(1);
});
