// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmdirSync, rmSync, statfsSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

// tsc leaves old output in place when a branch switch removes or renames a test.
export function compiledTests(pattern) {
  const { rootDir, outDir } = JSON.parse(readFileSync('tsconfig.json', 'utf8')).compilerOptions;
  return globSync(pattern).sort().filter(file => {
    if (file.endsWith('.test.mjs')) return true; // Core also runs uncompiled script tests.
    const source = join(rootDir, relative(outDir, file).replace(/\.js$/, '.ts'));
    if (statSync(source, { throwIfNoEntry: false })?.isFile()) return true;
    console.log(`Skipping orphan compiled test: ${file} (missing ${source})`);
    return false;
  });
}

export function testBase(dir, allowShm) {
  const base = realpathSync(dir);
  return allowShm !== '1' && inMemory(base) ? '/var/tmp' : base;
}

function dead(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; } // Permission denied is not proof of death.
}

// Only directories need write permission to remove their contents. Never follow
// a link or change file modes (a file could have hard links outside this run).
function prepareDirectory(path) {
  const info = lstatSync(path);
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  if ((info.mode & 0o700) !== 0o700) chmodSync(path, info.mode | 0o700);
  return readdirSync(path).reduce((sum, name) => sum + prepareDirectory(join(path, name)), 0);
}

function removeRun(dir) {
  const marker = join(dir, '.noga-run');
  for (const name of readdirSync(dir)) {
    if (name === '.noga-run') continue;
    const path = join(dir, name);
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
      prepareDirectory(path);
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  rmdirSync(marker);
  try {
    rmdirSync(dir);
  } catch (error) {
    // A surviving worker created another file during removal. Leave it reclaimable.
    if (error.code === 'ENOTEMPTY') mkdirSync(marker);
    throw error;
  }
}

function reap(base) {
  if (!process.getuid) return;
  const cutoff = Date.now() - 3600000;
  let count = 0, bytes = 0;
  for (const name of readdirSync(base)) {
    const match = /^noga-run-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(name);
    if (!match) continue;
    const dir = join(base, name);
    try {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid() || info.mtimeMs >= cutoff || !dead(Number(match[1]))) continue;
      if (!lstatSync(join(dir, '.noga-run'), { throwIfNoEntry: false })?.isDirectory()) continue;
      const size = prepareDirectory(dir);
      removeRun(dir);
      bytes += size;
      count++;
    } catch (error) {
      // Another runner can have just removed the same abandoned directory.
      if (error.code !== 'ENOENT') console.warn(`Cannot clean ${name}: ${error.message}`);
    }
  }
  console.log(`Test cleanup removed ${count} stale run(s), ${bytes} bytes`);
}

function inMemory(path) {
  return path === '/dev/shm' || path.startsWith('/dev/shm/');
}

function runBase(preferShm) {
  const allowShm = process.env.NOGA_TEST_TMPFS === '0' ? '0' : process.env.NOGA_TEST_SHM;
  // Only workspaces that opt in may override an inherited disk TMPDIR.
  // Others (e.g. machine) execute temporary scripts and need an executable mount.
  if (!preferShm || allowShm !== '1') {
    const base = testBase(tmpdir(), allowShm);
    reap(base);
    return base;
  }
  // Reclaim abandoned runs before testing whether 2 GiB are available.
  try {
    reap('/dev/shm');
    const s = statfsSync('/dev/shm');
    if (s.bavail * s.bsize >= 2 * 2 ** 30) return '/dev/shm';
  } catch { /* Shared memory unavailable. */ }
  const disk = testBase(tmpdir(), '0');
  reap(disk);
  return disk;
}

async function withTestRun(run, preferShm) {
  const base = runBase(preferShm);
  let child, stopped;
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  function stop(signal) {
    stopped ??= signal;
    if (!child?.pid) return;
    // The test workers are grandchildren. Give node --test its own process group.
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  const dir = mkdtempSync(join(base, `noga-run-${process.pid}-`));
  console.log(`test files ${inMemory(base) ? 'in memory' : 'on disk'}: ${dir}`);
  // In a different PID namespace even a live process can look dead.
  const heartbeat = setInterval(() => {
    const now = new Date();
    try { utimesSync(dir, now, now); }
    catch (error) { console.warn(`Cannot refresh ${dir}: ${error.message}`); }
  }, 5 * 60000);
  async function node(args, env) {
    if (stopped) return 1;
    child = spawn(process.execPath, args, {
      stdio: 'inherit', detached: process.platform !== 'win32',
      env: { ...process.env, ...env, TMPDIR: dir },
    });
    const [code, signal] = await once(child, 'exit');
    child = undefined;
    stopped ??= signal;
    return code ?? 1;
  }
  for (const signal of signals) process.on(signal, stop);
  try {
    mkdirSync(join(dir, '.noga-run'));
    process.exitCode = await run(node, dir);
  } finally {
    clearInterval(heartbeat);
    try { removeRun(dir); }
    catch (error) { console.warn(`Cannot clean ${dir}: ${error.message}`); }
    for (const signal of signals) process.off(signal, stop);
    if (stopped) process.kill(process.pid, stopped);
  }
}

if (import.meta.main) {
  const [pattern, ...nodeArgs] = process.argv.slice(2);
  const preferShm = nodeArgs[0] === '--prefer-shm';
  if (preferShm) nodeArgs.shift();
  await withTestRun(async node => {
    const tests = compiledTests(pattern);
    // A workspace driver can run follow-up checks in the same directory
    // and process group, without importing this program.
    if (nodeArgs[0] === '--driver') {
      if (!tests.length) throw Error('No matching tests with source.');
      return node([...nodeArgs.slice(1), ...tests]);
    }
    // Passing no paths starts Node's automatic discovery, which would pick up the orphans.
    if (tests.length) return node(['--test', ...nodeArgs, ...tests]);
    console.log('No matching tests with source.');
    return 0;
  }, preferShm);
}
