import { open, stat, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileExists, newestMtimeMs } from './audit-code-wrapper-io.mjs';
import { resolveWithinRoot } from '../scripts/shared/primitives.mjs';

// sites-pinned: none - Test-suite reduction removed the bound test.
const repoRoot = join(import.meta.dirname, '..');
const distEntry = join(repoRoot, 'dist', 'audit', 'index.js');
const tsconfigPath = join(repoRoot, 'tsconfig.json');
const sourceRoot = join(repoRoot, 'src');
const buildLockPath = join(repoRoot, '.audit-code-build.lock');
const BUILD_LOCK_MAX_AGE_MS = 5 * 60 * 1000;
const BUILD_LOCK_WAIT_TIMEOUT_MS = 2 * 60 * 1000;
const BUILD_LOCK_WAIT_INTERVAL_MS = 200;

function npmExecutable() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function resolveSpawn(command, args) {
  if (!(process.platform === 'win32' && /\.(cmd|bat)$/i.test(command))) {
    return { command, args };
  }
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', [command, ...args].map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s"]/u.test(arg)) return arg;
      return `"${arg.replace(/"/g, '""')}"`;
    }).join(' ')],
  };
}

function runBuild(command, args) {
  return /** @type {Promise<void>} */ (new Promise((resolvePromise, rejectPromise) => {
    const resolved = resolveSpawn(command, args);
    const child = spawn(resolved.command, resolved.args, {
      cwd: repoRoot,
      // Auto-rebuild output is diagnostic — route both child streams to the
      // parent's stderr (fd 2) so npm's `> audit-tools@… build` banner can
      // never pollute the wrapper's stdout JSON channel when a caller captures it.
      stdio: ['ignore', 2, 2],
      env: process.env,
    });
    child.on('error', rejectPromise);
    child.on('exit', (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(new Error(`Command failed with exit code ${code}.`));
    });
  }));
}

export async function shouldBuildDistForPaths({
  distEntryPath,
  sourceRootPath,
  tsconfigPath: tsconfigPathValue,
}) {
  if (!(await fileExists(distEntryPath))) {
    if (!(await fileExists(sourceRootPath)) || !(await fileExists(tsconfigPathValue))) {
      throw new Error(
        'Bundled dist is missing and source files are unavailable for rebuild.',
      );
    }
    return true;
  }

  if (!(await fileExists(sourceRootPath)) || !(await fileExists(tsconfigPathValue))) {
    return false;
  }

  const distMtime = (await stat(distEntryPath)).mtimeMs;
  const sourceMtime = await newestMtimeMs(sourceRootPath);
  const tsconfigMtime = (await stat(tsconfigPathValue)).mtimeMs;
  const baseConfigPath = join(dirname(tsconfigPathValue), 'tsconfig.base.json');
  const baseConfigMtime = (await fileExists(baseConfigPath)) ? (await stat(baseConfigPath)).mtimeMs : 0;
  const newestInput = Math.max(sourceMtime, tsconfigMtime, baseConfigMtime);
  return distMtime < newestInput;
}

async function shouldBuildDist() {
  if (await fileExists(join(repoRoot, ".audit-tools-build-incomplete"))) return true;
  if (await fileExists(join(sourceRoot, "shared", "index.ts")) &&
      !(await fileExists(join(repoRoot, "dist", "shared", "index.js")))) return true;
  return await shouldBuildDistForPaths({
    distEntryPath: distEntry,
    sourceRootPath: sourceRoot,
    tsconfigPath,
  });
}

async function waitForPeerBuild() {
  const start = Date.now();

  while (true) {
    if (!(await fileExists(buildLockPath))) {
      return;
    }

    if (Date.now() - start > BUILD_LOCK_WAIT_TIMEOUT_MS) {
      throw new Error(`Timed out waiting for build lock ${buildLockPath}.`);
    }

    await new Promise((r) => setTimeout(r, BUILD_LOCK_WAIT_INTERVAL_MS));
  }
}

/** @param {() => boolean | Promise<boolean>} shouldBuild */
async function acquireBuildLock(shouldBuild) {
  while (true) {
    try {
      const handle = await open(buildLockPath, 'wx');
      const acquiredAt = new Date().toISOString();
      await handle.writeFile(JSON.stringify({ pid: process.pid, acquired_at: acquiredAt }));
      process.stderr.write(JSON.stringify({ event: "build_lock_acquired", pid: process.pid, lock: buildLockPath, acquired_at: acquiredAt }) + '\n');
      return handle;
    } catch (error) {
      if (error && /** @type {any} */ (error).code === 'EEXIST') {
        try {
          const lockStats = await stat(buildLockPath);
          if (Date.now() - lockStats.mtimeMs > BUILD_LOCK_MAX_AGE_MS) {
            await unlink(buildLockPath).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }

        await waitForPeerBuild();
        if (!(await shouldBuild())) {
          return null;
        }
        continue;
      }
      throw error;
    }
  }
}

export function assertWorkspaceInstalled({ checkoutRoot, sharedManifestPath }) {
  if (!sharedManifestPath) {
    throw new Error(
      'Dependencies are not installed for this checkout. Run `npm install` from ' +
        'the repository root, then retry — building from source needs node_modules ' +
        '(including the audit-tools/shared workspace link).',
    );
  }

  // The containment decision, through the shared primitive: a manifest on
  // another win32 drive / UNC root makes `relative()` return an ABSOLUTE path,
  // where the bare prefix test read "contained".
  if (resolveWithinRoot(checkoutRoot, sharedManifestPath) === null) {
    throw new Error(
      `audit-tools/shared resolved to ${sharedManifestPath}, outside this ` +
        `checkout (${checkoutRoot}). node_modules was never installed here — ` +
        'common in a fresh git worktree — so building would typecheck against ' +
        "another checkout's stale dist and report phantom \"missing export\" " +
        "errors. Run `npm install` from this checkout's root.",
    );
  }
}

// The audit and remediation entry points write the same dist. Recheck the
// caller's own entry after a peer completes, not the peer's output.
/** @template T @param {() => boolean | Promise<boolean>} shouldBuild @param {() => T | Promise<T>} build */
export async function coordinateDistBuild(shouldBuild, build) {
  if (!(await fileExists(buildLockPath)) && !(await shouldBuild())) {
    return;
  }

  const lockHandle = await acquireBuildLock(shouldBuild);
  if (!lockHandle) {
    return;
  }

  // sites-pinned: none - Test-suite reduction removed the bound test.
  const errors = [];
  /** @type {T | undefined} */
  let result;
  try {
    if (await shouldBuild()) result = await build();
  } catch (error) {
    errors.push(error);
  }
  try {
    await lockHandle.close();
  } catch (error) {
    errors.push(new Error(`Could not close build lock ${buildLockPath}: ${error}`, { cause: error }));
  }
  try {
    await unlink(buildLockPath);
    process.stderr.write(JSON.stringify({ event: "build_lock_released", pid: process.pid, lock: buildLockPath, released_at: new Date().toISOString() }) + '\n');
  } catch (error) {
    errors.push(new Error(`Could not release build lock ${buildLockPath}: ${error}`, { cause: error }));
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join('\n'));
  return result;
}

export async function ensureBuilt() {
  await coordinateDistBuild(shouldBuildDist, () => runBuild(npmExecutable(), ['run', 'build']));
}
