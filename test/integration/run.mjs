// Launches VS Code with the extension under development and runs suite.cjs
// inside it, once with proposed APIs enabled and once without.
//
// Uses the installed VS Code when VSCODE_PATH is set or the default macOS path
// exists, with a throwaway profile, extensions folder, workspace and store.
import { runTests } from '@vscode/test-electron';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const macDefault = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const vscodeExecutablePath = process.env.VSCODE_PATH || (fs.existsSync(macDefault) ? macDefault : undefined);
const modes = process.argv.slice(2).length ? process.argv.slice(2) : ['proposed', 'stable'];

let failed = false;
for (const mode of modes) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `cr-it-${mode}-`)));
  const workspace = path.join(tmp, 'workspace');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(home, 'store', 'events'), { recursive: true });
  // A baseline left from an earlier session, to check pending reviews survive a restart.
  const seeded = path.join(fs.realpathSync.native(workspace), 'seeded.txt');
  fs.writeFileSync(seeded, 'new line\nsame\n');
  const key = crypto.createHash('sha256').update(seeded, 'utf8').digest('hex');
  fs.mkdirSync(path.join(home, 'store', 'baselines'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'store', 'baselines', `${key}.json`),
    JSON.stringify({ path: seeded, existed: true, content: 'old line\nsame\n', createdAt: new Date().toISOString(), sessionId: 'earlier' }),
  );
  console.log(`\n=== Integration tests (${mode}) in ${tmp} ===`);
  try {
    await runTests({
      vscodeExecutablePath,
      version: vscodeExecutablePath ? undefined : '1.151.0',
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(root, 'test/integration/suite.cjs'),
      launchArgs: [
        workspace,
        '--disable-extensions',
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        `--user-data-dir=${path.join(tmp, 'user')}`,
        `--extensions-dir=${path.join(tmp, 'ext')}`,
        ...(mode === 'proposed' ? ['--enable-proposed-api=be-code.claude-review'] : []),
      ],
      extensionTestsEnv: {
        CLAUDE_REVIEW_HOME: home,
        CR_MODE: mode,
        CR_WORKSPACE: workspace,
        CR_HOOK: path.join(root, 'hook/hook.js'),
        ...(process.env.CR_ONLY ? { CR_ONLY: process.env.CR_ONLY } : {}),
      },
    });
  } catch (err) {
    failed = true;
    console.error(`Integration tests (${mode}) failed:`, err?.message ?? err);
  }
}
process.exit(failed ? 1 : 0);
