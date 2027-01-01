#!/usr/bin/env node
'use strict';
/*
 * Better Claude Code Review uninstaller. Reverses install.js:
 *
 *   node uninstall.js [--insiders] [--dry-run] [--yes]
 *
 * Removes the hooks from ~/.claude/settings.json, removes the argv.json entry,
 * uninstalls the extension, and deletes ~/.claude-review/ after asking (it may
 * hold reviews you have not finished). With --yes, ~/.claude-review/ is only
 * deleted when it holds no pending reviews.
 */
const fs = require('fs');
const path = require('path');
const lib = require('./lib');

const HELP = `Usage: node uninstall.js [options]

  --insiders   Configure VS Code Insiders instead of VS Code
  --dry-run    Print what would change, change nothing
  --yes, -y    Do not ask questions (keeps ~/.claude-review if reviews are pending)
`;

function pendingBaselines(storeDir) {
  try {
    return fs.readdirSync(path.join(storeDir, 'baselines')).filter((f) => f.endsWith('.json') && !f.startsWith('.')).length;
  } catch {
    return 0;
  }
}

async function main() {
  const opts = lib.parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const p = lib.paths(opts.insiders);
  const dry = opts.dryRun ? '[dry run] ' : '';
  const summary = [];
  const backups = [];

  const closed = opts.dryRun ? true : await lib.waitForVsCodeClosed(opts);

  // The hooks and ~/.claude-review are shared by VS Code and VS Code Insiders.
  // Keep them while the other edition still has the extension enabled.
  const otherLabel = opts.insiders ? 'VS Code' : 'VS Code Insiders';
  const otherUses = lib.hasProposedApi(lib.readText(lib.paths(!opts.insiders).argvJson));
  if (otherUses) {
    console.log(`${otherLabel} still uses Better Claude Code Review, so the Claude Code hooks and ${p.reviewHome} stay. Run uninstall for ${otherLabel} too to remove them.`);
    summary.push(`Kept the Claude Code hooks and ${p.reviewHome} (still used by ${otherLabel})`);
  }

  // Hooks.
  const settingsText = otherUses ? undefined : lib.readText(p.claudeSettings);
  if (settingsText !== undefined) {
    const res = lib.removeHooks(settingsText, p.claudeSettings);
    if (res.changed) {
      console.log(`${dry}Removing hooks from ${p.claudeSettings}`);
      const b = lib.writeWithBackup(p.claudeSettings, res.text, opts);
      if (b) backups.push(b);
      summary.push('Claude Code settings: removed the hooks');
    }
  }

  // argv.json.
  const argvText = lib.readText(p.argvJson);
  if (argvText !== undefined) {
    const res = lib.removeProposedApi(argvText, lib.EXTENSION_ID, p.argvJson);
    if (res.changed) {
      console.log(`${dry}Removing ${lib.EXTENSION_ID} from ${p.argvJson}`);
      const b = lib.writeWithBackup(p.argvJson, res.text, opts);
      if (b) backups.push(b);
      summary.push('argv.json: removed the enable-proposed-api entry');
    }
  }

  // Extension.
  const cli = lib.findCodeCli(opts.insiders);
  if (cli) {
    console.log(`${dry}Uninstalling ${lib.EXTENSION_ID}`);
    if (!opts.dryRun) {
      const res = lib.run(cli, ['--uninstall-extension', lib.EXTENSION_ID]);
      if (res.status !== 0) console.log(`  (VS Code said: ${(res.stderr || res.stdout).trim()})`);
    }
    summary.push('Extension: uninstalled');
  } else {
    console.log(`Could not find the ${opts.insiders ? 'code-insiders' : 'code'} command; uninstall the extension from VS Code's Extensions view.`);
  }

  // ~/.claude-review.
  if (!otherUses && fs.existsSync(p.reviewHome)) {
    const pending = pendingBaselines(p.storeDir);
    const note = pending ? ` It holds ${pending} review${pending === 1 ? '' : 's'} you have not finished.` : '';
    let remove;
    if (opts.yes) {
      remove = pending === 0;
      if (!remove) console.log(`Keeping ${p.reviewHome}.${note} Delete it yourself when you are done.`);
    } else {
      remove = await lib.confirm(`Delete ${p.reviewHome}?${note}`, opts);
    }
    if (remove) {
      console.log(`${dry}Deleting ${p.reviewHome}`);
      if (!opts.dryRun) fs.rmSync(p.reviewHome, { recursive: true, force: true });
      summary.push(`Deleted ${p.reviewHome}`);
    } else {
      summary.push(`Kept ${p.reviewHome}`);
    }
  }

  console.log(`\n${opts.dryRun ? 'Dry run: nothing was changed. This would do:' : 'Done.'}`);
  for (const s of summary) console.log(`  - ${s}`);
  if (backups.length) {
    console.log('Backups:');
    for (const b of backups) console.log(`  - ${b}`);
  }
  if (!opts.dryRun) console.log(`\nRestart VS Code fully${closed ? '' : ' (quit every window, then open it again)'}.`);
}

main().catch((err) => {
  console.error(`Uninstall failed: ${err.message}`);
  process.exit(1);
});
