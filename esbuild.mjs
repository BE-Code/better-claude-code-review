// Bundles the extension into dist/extension.js and the installer scripts into
// dist/scripts/*.js (with jsonc-parser inlined so they can ship as single files).
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
};

import { existsSync } from 'fs';

const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] },
  // jsonc-parser's default entry is a UMD build with dynamic requires that
  // esbuild cannot inline; its ESM entry bundles cleanly.
  { ...common, entryPoints: ['scripts/install.js'], outfile: 'dist/scripts/install.js', sourcemap: false, minify: false, mainFields: ['module', 'main'] },
  { ...common, entryPoints: ['scripts/uninstall.js'], outfile: 'dist/scripts/uninstall.js', sourcemap: false, minify: false, mainFields: ['module', 'main'] },
];

const ready = builds.filter((b) => existsSync(b.entryPoints[0]));

if (watch) {
  const ctx = await esbuild.context(builds[0]);
  await ctx.watch();
} else {
  await Promise.all(ready.map((b) => esbuild.build(b)));
}
