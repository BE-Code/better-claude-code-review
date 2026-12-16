// Builds the .vsix and assembles release/ with everything a user needs:
//   claude-edit-review-<version>.vsix, install.js, uninstall.js, hook.js, README.md
// Run through `npm run package`, which type-checks, tests and bundles first.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const out = path.join(root, 'release');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);

const vsix = path.join(out, `${pkg.name}-${pkg.version}.vsix`);
execFileSync(
  process.execPath,
  [path.join(root, 'node_modules/@vscode/vsce/vsce'), 'package', '--no-dependencies', '--allow-missing-repository', '--skip-license', '--readme-path', 'scripts/RELEASE_README.md', '--out', vsix],
  { cwd: root, stdio: 'inherit' },
);

for (const [from, to] of [
  ['dist/scripts/install.js', 'install.js'],
  ['dist/scripts/uninstall.js', 'uninstall.js'],
  ['hook/hook.js', 'hook.js'],
  ['scripts/RELEASE_README.md', 'README.md'],
]) {
  fs.copyFileSync(path.join(root, from), path.join(out, to));
}
console.log(`\nRelease ready in ${path.relative(process.cwd(), out) || out}:`);
for (const f of fs.readdirSync(out)) console.log(`  ${f}`);
