// sites-pinned: none - Test-suite reduction removed the bound test.
// Linked smoke: `npm link` this checkout into a disposable npm prefix, then run
// the whole audit flow through that prefix's bin. Flow + assertions live in ./smoke-audit-flow.mjs, shared with
// the packaged smoke; this file owns only the linked installation shape.

import "../shared/hermetic-state-dir.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRunCommand,
  createSmokeLog,
  platformCommand,
} from "../shared/smoke-process.mjs";
import {
  runAuditFlowPhase,
  runEnsurePhase,
  runInstallPhase,
  withTempRepo,
} from "./smoke-audit-flow.mjs";

const SMOKE_LABEL = "linked";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const packageJsonPath = join(repoRoot, "package.json");
const packageVersion = JSON.parse(
  await readFile(packageJsonPath, "utf8"),
).version;
const liveCommandOutput = true;

const log = createSmokeLog(SMOKE_LABEL);
const runCommand = createRunCommand({ smokeLabel: SMOKE_LABEL, defaultCwd: repoRoot });

async function main(prefix) {
  const smokeStart = Date.now();
  let stepStart = Date.now();
  log.step("npm link");
  // npm's CLI --prefix changes the local package root as well as the global
  // destination. The env setting changes the destination but keeps cwd as
  // the source checkout. Remove conflicting spellings, including on Windows.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_prefix"),
  );
  env.NPM_CONFIG_PREFIX = prefix;
  await runCommand(platformCommand("npm"), [
    "link", "--global=false", "--dry-run=false", "--bin-links", "--ignore-scripts", "--no-audit", "--no-fund",
  ], {
    cwd: repoRoot,
    env,
    liveOutput: liveCommandOutput,
    label: "npm link",
    failureHint:
      "Confirm the repository builds locally and npm can create a link in the temporary prefix.",
  });
  log.elapsed("npm link", stepStart);
  const auditCodeCommand = process.platform === "win32"
    ? join(prefix, "audit-code.cmd")
    : join(prefix, "bin", "audit-code");

  stepStart = Date.now();
  log.step("--version check");
  const versionOutput = (
    await runCommand(auditCodeCommand, ["--version"], {
      label: "audit-code --version",
      failureHint:
        "Confirm npm link created the audit-code binary in the temporary prefix.",
    })
  ).stdout.trim();
  assert.equal(versionOutput, packageVersion);
  log.elapsed("--version check", stepStart);

  await withTempRepo("audit-code-smoke-", async (root) => {
    await runEnsurePhase({ runCommand, auditCodeCommand, root, log });
    await runInstallPhase({
      runCommand,
      auditCodeCommand,
      root,
      log,
      expectedPromptSourcePath: join(
        repoRoot,
        "skills",
        "audit-code",
        "audit-code.prompt.md",
      ),
    });
    await runAuditFlowPhase({
      runCommand,
      auditCodeCommand,
      root,
      log,
    });
  });

  log.success(
    `Validated npm link installation, linked host bootstrap surfaces, and the next-step/submit/present_report audit flow. Total elapsed: ${Math.round((Date.now() - smokeStart) / 1000)}s.`,
  );
}

const tempRoot = await realpath(tmpdir());
const prefix = await mkdtemp(join(tempRoot, "audit-code-linked-prefix-"));
try {
  await main(prefix);
} finally {
  // Do not follow a replaced prefix, call npm uninstall or touch the
  // caller's default installation, even when link fails partway through.
  try {
    const target = await realpath(prefix);
    if (target !== prefix || dirname(target) !== tempRoot) {
      throw new Error("the temporary prefix no longer resolves to its original directory");
    }
    await rm(target, { recursive: true, force: true });
  } catch (error) {
    log.warning(`could not remove temporary npm prefix ${prefix}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
