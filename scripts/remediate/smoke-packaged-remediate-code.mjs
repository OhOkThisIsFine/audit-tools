#!/usr/bin/env node
// sites-pinned: none - Test-suite reduction removed the bound test.
import "../shared/hermetic-state-dir.mjs";
import { spawnSync } from "child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { resolveSmokeTarball } from "../shared/smoke-tarball.mjs";
import { platformCommand } from "../shared/smoke-process.mjs";
import { resolveSpawn } from "../shared/spawn-shell.mjs";

const pkgRoot = dirname(dirname(import.meta.dirname));
const packageVersion = JSON.parse(
  readFileSync(join(pkgRoot, "package.json"), "utf8"),
).version;
const npm = platformCommand("npm");

function spawnNpm(args, options) {
  const resolved = resolveSpawn(npm, args);
  // windowsHide LAST so a caller's `options` can never clobber it (INV-WH) — the same
  // force-last contract tests/helpers/spawn.mjs uses.
  return spawnSync(resolved.command, resolved.args, { ...options, windowsHide: true });
}

function defaultSmokeTmpRoot() {
  if (process.env.REMEDIATE_CODE_SMOKE_TMP_ROOT) {
    return process.env.REMEDIATE_CODE_SMOKE_TMP_ROOT;
  }
  return join(tmpdir(), ".remediate-code-smoke-tmp");
}

const smokeTmpRoot = defaultSmokeTmpRoot();
mkdirSync(smokeTmpRoot, { recursive: true });
const smokeRoot = mkdtempSync(join(smokeTmpRoot, "remediate-code-smoke-"));
const npmCacheDir = join(smokeRoot, "npm-cache");
mkdirSync(npmCacheDir, { recursive: true });

// Strip inherited npm_config_* overrides and publish credentials so that a
// nested `npm publish --dry-run` in the parent process does not suppress
// tarball creation or inject auth tokens into the child install.
function isolatedNpmEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.toLowerCase().startsWith("npm_config_") ||
      key.toLowerCase() === "node_auth_token" ||
      key.toLowerCase() === "npm_token"
    )
      continue;
    env[key] = value;
  }
  env.npm_config_dry_run = "false";
  env.NPM_CONFIG_DRY_RUN = "false";
  env.npm_config_cache = npmCacheDir;
  env.NPM_CONFIG_CACHE = npmCacheDir;
  return { ...env, ...extra };
}

let passed = 0;
let failed = 0;

function check(label, fn) {
  try {
    fn();
    console.log(`  PASS ${label}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL ${label}: ${/** @type {any} */ (err).message}`);
    failed++;
  }
}

const smokeStart = Date.now();
console.log("smoke:packaged-remediate-code");

// 1. Resolve the single audit-tools tarball. One tarball serves both packaged smokes
// (scripts/shared/smoke-tarball.mjs): the shared pack step produces it, this smoke
// reuses it while it is still current and packs for itself otherwise, so a standalone
// run never depends on gate order.
const packStart = Date.now();
let tarball;
try {
  const resolvedTarball = resolveSmokeTarball();
  tarball = resolvedTarball.tarballPath;
  console.log(
    `  ${resolvedTarball.packed ? "packed" : "reused"}: ${tarball} (${Date.now() - packStart}ms)`,
  );
} catch (err) {
  console.error(`resolving the packaged tarball failed after ${Date.now() - packStart}ms:`, /** @type {any} */ (err).message);
  rmSync(smokeRoot, { recursive: true, force: true });
  process.exit(1);
}

// 2. Install into temp dir
const installDir = join(smokeRoot, "install");
mkdirSync(installDir, { recursive: true });
const fakeHome = join(installDir, "home");
const nodeModulesDir = join(installDir, "node_modules");

try {
  const initResult = spawnNpm(["init", "-y"], {
    cwd: installDir,
    encoding: "utf8",
    env: isolatedNpmEnv(),
  });
  if (initResult.status !== 0) {
    throw new Error(`npm init -y failed (exit ${initResult.status ?? initResult.signal ?? "unavailable"}): ${initResult.stderr || initResult.error?.message || "no stderr"}`);
  }
  const installStart = Date.now();
  // npm 12+ blocks dependency install scripts unless approved; the smoke exists
  // to verify OUR tarball's postinstall, and the install dir is hermetic — allow
  // scripts explicitly (older npm silently ignores the unknown config).
  const installResult = spawnNpm(["install", "--no-package-lock", tarball], {
    cwd: installDir,
    encoding: "utf8",
    env: isolatedNpmEnv({
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      npm_config_dangerously_allow_all_scripts: "true",
    }),
  });

  if (installResult.status !== 0) {
    console.error(`npm install failed after ${Date.now() - installStart}ms:`, installResult.stderr);
    failed++;
  } else {
    console.log(`  installed (${Date.now() - installStart}ms)`);
    const binPath = join(nodeModulesDir, ".bin", "remediate-code");

    check("bin/remediate-code exists after install", () => {
      const candidates = [binPath, binPath + ".cmd", binPath + ".ps1"];
      if (!candidates.some((p) => existsSync(p))) {
        throw new Error(`none of ${candidates.join(", ")} found`);
      }
    });

    // Exercise npm's actual shim/symlink, including the Windows .cmd adapter.
    const installedBin = process.platform === "win32" ? `${binPath}.cmd` : binPath;
    const runInstalled = (flag) => {
      const resolved = resolveSpawn(installedBin, [flag]);
      const result = spawnSync(resolved.command, resolved.args, {
        encoding: "utf8",
        windowsHide: true,
      });
      if (result.error || result.status !== 0) {
        throw new Error(`${flag}: ${result.error?.message ?? `exit ${result.status}`}`);
      }
      return result.stdout.trim();
    };

    check(`installed remediate-code --version prints exactly ${packageVersion}`, () => {
      const output = runInstalled("--version");
      if (output !== packageVersion) throw new Error(`got: ${JSON.stringify(output)}`);
    });

    check("installed remediate-code --help renders its CLI usage", () => {
      const output = runInstalled("--help");
      if (!/^Usage: remediate-code\b/mu.test(output)) {
        throw new Error(`unexpected help: ${JSON.stringify(output)}`);
      }
    });

    check("postinstall installed ~/.claude/commands/remediate-code.md", () => {
      const target = join(fakeHome, ".claude", "commands", "remediate-code.md");
      if (!existsSync(target)) throw new Error(`not found at ${target}`);
    });

    check("installed command content matches source body (no frontmatter)", () => {
      const target = join(fakeHome, ".claude", "commands", "remediate-code.md");
      const installed = readFileSync(target, "utf8");
      const rawSource = readFileSync(
        join(pkgRoot, "skills", "remediate-code", "remediate-code.prompt.md"),
        "utf8",
      );
      const normalized = rawSource.replace(/\r\n/g, "\n");
      const fmMatch = normalized.match(/^---\n[\s\S]*?\n---\n?/u);
      const sourceBody = fmMatch ? normalized.slice(fmMatch[0].length) : normalized;
      if (installed !== sourceBody) throw new Error("content mismatch (installed command should have frontmatter stripped)");
    });
  }
} finally {
  // The tarball is deliberately left in the shared pack cache — it is the artifact the
  // sibling packaged smoke installs, and it lives outside the repo.
  rmSync(smokeRoot, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed (${Date.now() - smokeStart}ms total)`);
if (failed > 0) process.exit(1);
