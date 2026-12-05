#!/usr/bin/env node
// sites-pinned: none - Test-suite reduction removed the bound test.
// Build owner and shared checkout-local admission for readers of dist/.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hashContent, processAlive } from "./primitives.mjs";

const repoRoot = join(import.meta.dirname, "../..");
// npm's shell can supply a differently cased checkout path on Windows.
const comparablePath = path => process.platform === "win32" ? path.toLowerCase() : path;
const lockDir = join(tmpdir(), `audit-tools-vitest-${hashContent(comparablePath(repoRoot), { length: 12 })}.holders`);

/** @param {"build" | "suite"} kind @param {string} [token] */
export function acquireDistOwnership(kind, token = randomUUID()) {
  mkdirSync(lockDir, { recursive: true });
  const name = kind === "build" ? `build-${token}.json` : `${token}.json`;
  const path = join(lockDir, name);
  const pending = join(lockDir, `${name}.pending`);
  const release = () => rmSync(path, { force: true });
  try {
    writeFileSync(pending, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: "wx" });
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }

  // Publish before checking. Two conflicting entrants cannot both miss one
  // another: the one publishing second must see the first if it is still active.
  // Contenders may both back out, but concurrent suites never conflict.
  // Unique final names also prevent a stale-holder sweep erasing a new owner.
  try {
    for (const entry of readdirSync(lockDir)) {
      if (!entry.endsWith(".json") || entry === name || (kind === "suite" && !entry.startsWith("build-"))) continue;
      const otherPath = join(lockDir, entry);
      let holder;
      try {
        holder = JSON.parse(readFileSync(otherPath, "utf8"));
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") continue;
        throw new Error(`Cannot verify dist owner ${otherPath}`, { cause: error });
      }
      if (!Number.isInteger(holder?.pid) || holder.pid <= 0) {
        throw new Error(`Cannot verify dist owner ${otherPath}`);
      }
      if (processAlive(holder.pid)) {
        throw new Error(`Refusing to start ${kind}: dist ownership conflicts with pid ${holder.pid} (started ${holder.startedAt}). Retry after it finishes.`);
      }
      rmSync(otherPath, { force: true });
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

function runStage(label, args) {
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: "inherit", windowsHide: true });
  if (result.status !== 0 || result.error || result.signal) {
    throw new Error(`${label} failed (${result.error?.message ?? result.signal ?? result.status})`, { cause: result.error });
  }
}

function main(args) {
  if (args.length === 1 && args[0] === "--print-lock-dir") {
    process.stdout.write(lockDir);
    return;
  }
  if (args.length) throw new Error("Unexpected build arguments");
  const release = acquireDistOwnership("build");
  const incomplete = join(repoRoot, ".audit-tools-build-incomplete");
  try {
    writeFileSync(incomplete, "Dist build has not completed successfully.\n");
    runStage("clean-dist", [join(repoRoot, "scripts/shared/clean-dist.mjs")]);
    const compiler = createRequire(import.meta.url).resolve(join(repoRoot, "node_modules/typescript/bin/tsc"));
    runStage("TypeScript emit", [compiler, "-p", "tsconfig.json"]);
    rmSync(incomplete);
  } finally {
    release();
  }
}

if (process.argv[1] && comparablePath(resolve(process.argv[1])) === comparablePath(import.meta.filename)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
