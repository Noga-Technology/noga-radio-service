// SPDX-License-Identifier: GPL-3.0-or-later
// tsc leaves old output in place when a branch switch removes or renames a test.
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const [pattern, ...nodeArgs] = process.argv.slice(2);
const { rootDir, outDir } = JSON.parse(readFileSync('tsconfig.json', 'utf8')).compilerOptions;
const tests = globSync(pattern).sort().filter(file => {
  if (file.endsWith('.test.mjs')) return true; // Core also runs uncompiled script tests.
  const source = join(rootDir, relative(outDir, file).replace(/\.js$/, '.ts'));
  if (statSync(source, { throwIfNoEntry: false })?.isFile()) return true;
  console.log(`Skipping orphan compiled test: ${file} (missing ${source})`);
  return false;
});

// Passing no paths starts Node's automatic discovery, which would pick up the orphans.
if (!tests.length) {
  console.log('No matching tests with source.');
} else {
  const result = spawnSync(process.execPath, ['--test', ...nodeArgs, ...tests], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  else process.exitCode = result.status;
}
