#!/usr/bin/env node
// Thin wrapper: locates the built dist and delegates to it.
// Interprets the installer verbs (install, ensure, verify-install, install-host)
// locally via the B2 bootstrap; every other verb (e.g. next-step) is forwarded
// to dist/remediate/index.js.

import { fileURLToPath, pathToFileURL } from "url";
import { join } from "path";
import { existsSync, readdirSync, statSync, realpathSync } from "fs";
import { spawnSync } from "child_process";

// The installer (B2) is imported LAZILY inside main() only when an install verb
// is invoked, so the thin wrapper still loads (and hits the dist-not-found guard)
// on a published install where wrapper/ is present but for the normal run path we
// never pay to resolve it — and unit tests that copy this file alone still load.
const INSTALLER_MODULE = "./wrapper/remediate-code-wrapper-install-hosts.mjs";
// Same lazy treatment, same reason: the verb list and help bodies are shared
// with audit-code so the two bins cannot document the same verb differently.
const VERB_HELP_MODULE = "./wrapper/installer-verb-help.mjs";
// sites-pinned: none - Test-suite reduction removed the bound test.
const __dirname = import.meta.dirname;
const distEntry = join(__dirname, "dist", "remediate", "index.js");
const sourceRoot = join(__dirname, "src");
const tsconfigPath = join(__dirname, "tsconfig.json");
const baseConfigPath = join(__dirname, "tsconfig.base.json");

function newestMtimeMs(path) {
  const stats = statSync(path);
  if (!stats.isDirectory()) return stats.mtimeMs;
  let newest = stats.mtimeMs;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtimeMs(child));
    } else if (entry.isFile()) {
      newest = Math.max(newest, statSync(child).mtimeMs);
    }
  }
  return newest;
}

export function shouldBuildDist() {
  if (existsSync(join(__dirname, ".audit-tools-build-incomplete"))) return true;
  if (!existsSync(sourceRoot)) {
    return false;
  }
  if (!existsSync(distEntry) || !existsSync(join(__dirname, "dist", "shared", "index.js"))) {
    return true;
  }
  // Missing config files do not exempt stale source from rebuilding (CE-003).
  let newestInput = newestMtimeMs(sourceRoot);
  if (existsSync(tsconfigPath)) {
    newestInput = Math.max(newestInput, statSync(tsconfigPath).mtimeMs);
    if (existsSync(baseConfigPath)) {
      newestInput = Math.max(newestInput, statSync(baseConfigPath).mtimeMs);
    }
  }
  return statSync(distEntry).mtimeMs < newestInput;
}

// Default build runner (platform-branched npm run build). Injectable in
// ensureBuilt so the build-failure control flow is unit-testable without
// spawning a real build.
function runNpmBuild() {
  return process.platform === "win32"
    ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "npm run build"], {
        cwd: __dirname,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    : spawnSync("npm", ["run", "build"], {
        cwd: __dirname,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
}

// Returns true when it is safe to proceed to dist forwarding, false when a
// failed/signaled build has initiated a terminating exit action and the caller
// MUST stop. The signal branch of applyWrapperExitAction re-raises the signal
// and schedules a fallback exit but RETURNS control (the fallback can only fire
// once the event loop is free); without this boolean guard main() would then
// run its blocking spawnSync and forward the command against a stale/absent
// dist before the fallback ever fires (CE-002). The exit-code branch terminates
// synchronously, so it never reaches the `return false`.
/**
 * Emitted on stderr the moment a build is ATTEMPTED, before the build runs.
 *
 * Exported so a test can assert "a build was attempted" against the wrapper's
 * own signal instead of a literal copied into the test. The two signals below it
 * cannot serve that purpose: the spawn-failure message fires only when the spawn
 * itself errors (not when a build runs and fails), and the dist-not-found
 * advisory says "Run: npm run build" on the path where NO build was attempted —
 * so any regex loose enough to match a real build matched the no-build guard too.
 */
export const BUILD_ATTEMPT_MARKER = "remediate-code: auto-building dist";

export function ensureBuilt({
  shouldBuild = shouldBuildDist,
  runBuild = runNpmBuild,
  applyExit = applyWrapperExitAction,
} = {}) {
  if (!shouldBuild()) return true;
  // UNCONDITIONAL, and before the build: this marks the ATTEMPT, so it must not
  // be conditional on the attempt's outcome.
  process.stderr.write(`${BUILD_ATTEMPT_MARKER}\n`);
  const result = runBuild();
  if (result.stdout) process.stderr.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) {
    console.error(`remediate-code: failed to auto-build dist (${result.error.message})`);
  }
  if (result.status !== 0 || result.signal) {
    applyExit(getWrapperExitAction(result));
    return false;
  }
  return true;
}

export function getWrapperExitAction(result, platform = process.platform) {
  if (result.signal) {
    return platform === "win32"
      ? { type: "exit", code: 1 }
      : { type: "signal", signal: result.signal };
  }
  return { type: "exit", code: result.status ?? 1 };
}

export function applyWrapperExitAction(
  action,
  {
    kill = process.kill,
    exit = process.exit,
    setExitFallback = setTimeout,
  } = {},
) {
  if (action.type === "signal") {
    try {
      kill(process.pid, action.signal);
    } catch {
      exit(1);
      return;
    }
    setExitFallback(() => exit(1), 1000);
    return;
  }
  exit(action.code);
}

export async function main(argv = process.argv.slice(2)) {
  // Route installer verbs to the B2 bootstrap handlers BEFORE dist delegation —
  // these manage repo-local host assets and never touch the built orchestrator.
  const verb = argv[0];
  if (verb === "install" || verb === "ensure" || verb === "verify-install" || verb === "install-host") {
    // An informational flag never performs work. These verbs are intercepted
    // here, so commander's native `<verb> --help` never reaches them — without
    // this, `remediate-code install --help` ran the installer and wrote four
    // files. "Ask the tool what this does" is the likeliest first command a new
    // operator types, and two of these verbs write repo-local assets.
    const { wantsInstallerVerbHelp, installerVerbHelp } = await import(VERB_HELP_MODULE);
    if (wantsInstallerVerbHelp(argv)) {
      console.log(
        installerVerbHelp(verb, {
          usageName: "remediate-code.mjs",
          product: "/remediate-code",
        }),
      );
      return;
    }
    // Installer rendering also consumes the built shared library.
    if (!ensureBuilt()) return;
    const installer = await import(INSTALLER_MODULE);
    if (verb === "install") await installer.installBootstrap(argv.slice(1));
    else if (verb === "ensure") await installer.ensureBootstrap(argv.slice(1));
    else if (verb === "verify-install") await installer.verifyInstalledBootstrap(argv.slice(1));
    else await installer.installHostPrompt(argv.slice(1));
    return;
  }

  // A failed/signaled build returns false here; stop rather than forward the
  // command against a stale/absent dist (CE-002). The exit action is already
  // in flight (synchronous exit for a nonzero status, pending fallback exit for
  // a re-raised signal).
  if (!ensureBuilt()) return;
  if (!existsSync(distEntry)) {
    console.error("remediate-code: dist/remediate/index.js not found. Run: npm run build");
    process.exit(1);
  }

  // sites-pinned: none - Test-suite reduction removed the bound test.
  if (verb === "validate") {
    // Let the public process own cancellation and wait for the compiler to exit.
    const { program } = await import(pathToFileURL(distEntry).href);
    await program.parseAsync(argv, { from: "user" });
    return;
  }

  let stdioOptions;
  if (verb === "mcp" && process.platform === "win32") {
    const { windowsStdioCwd } = await import("./wrapper/stdio-cwd.mjs");
    const callerCwd = process.cwd();
    stdioOptions = {
      cwd: windowsStdioCwd(__dirname),
      env: { ...process.env, AUDIT_TOOLS_CALLER_CWD: callerCwd },
    };
  }
  const result = spawnSync(process.execPath, ["--no-warnings", distEntry, ...argv], {
    stdio: "inherit", ...stdioOptions,
  });
  applyWrapperExitAction(getWrapperExitAction(result));
}

// sites-pinned: none - Test-suite reduction removed the bound test.
// npm's POSIX bin is a symlink. Node resolves the module URL, but argv[1]
// retains the bin path; compare filesystem identities while keeping imports inert.
function invokedDirectly() {
  try {
    return process.argv[1] != null &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error; // unexpected filesystem failures must not become a silent CLI success
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
