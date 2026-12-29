// Builds the .vsix and assembles release/ with everything a user needs:
//   claude-review-<version>.vsix, install.js, uninstall.js, hook.js, README.md
// plus what a GitHub release attaches (see .github/workflows/release.yml):
//   install.sh                      downloads the bundle below and runs install.js
//   claude-review-<version>.tar.gz  the files above in a claude-review-<version>/ folder
// install.sh relies on that tarball name and folder: keep them in sync.
// Run through `npm run package`, which type-checks, tests and bundles first.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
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

// The bundle install.sh downloads.
const bundle = `${pkg.name}-${pkg.version}`;
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bundle-'));
try {
  fs.mkdirSync(path.join(staging, bundle));
  for (const f of fs.readdirSync(out)) fs.copyFileSync(path.join(out, f), path.join(staging, bundle, f));
  execFileSync('tar', ['-czf', path.join(out, `${bundle}.tar.gz`), '-C', staging, bundle], {
    stdio: 'inherit',
    // macOS tar would add ._* metadata files.
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
fs.copyFileSync(path.join(root, 'install.sh'), path.join(out, 'install.sh'));
fs.chmodSync(path.join(out, 'install.sh'), 0o755);

console.log(`\nRelease ready in ${path.relative(process.cwd(), out) || out}:`);
for (const f of fs.readdirSync(out)) console.log(`  ${f}`);
