// sites-pinned: none — the changed line only describes the completed smoke command in its success message
// Packaged smoke: install the packed tarball into a throwaway prefix, then run
// the whole audit flow through the installed bin. Flow + assertions live in
// ./smoke-audit-flow.mjs, shared with the linked smoke. This file owns the
// packaged installation shape and installed parser coverage witness.

import "../shared/hermetic-state-dir.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, stat, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveSmokeTarball } from "../shared/smoke-tarball.mjs";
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

const SMOKE_LABEL = "packaged";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const packageJsonPath = join(repoRoot, "package.json");
const packageVersion = JSON.parse(
  await readFile(packageJsonPath, "utf8"),
).version;
const requiredPackagedPaths = [
  "audit-code.mjs",
  "wrapper/audit-code-wrapper-lib.mjs",
  "package.json",
  "README.md",
  "dist/audit/index.js",
  "dist/audit/cli.js",
  "dist/audit/orchestrator/graphEnrichmentExecutor.js",
  "schemas/audit_result.schema.json",
  "skills/audit-code/SKILL.md",
  "skills/audit-code/agents/openai.yaml",
  "skills/audit-code/audit-code.prompt.md",
];
const verbose = process.env.AUDIT_CODE_VERBOSE === "1";
const liveCommandOutput = true;

const log = createSmokeLog(SMOKE_LABEL);
const runCommand = createRunCommand({ smokeLabel: SMOKE_LABEL, defaultCwd: repoRoot });

function installedAuditCodeCommand(installDir) {
  return process.platform === "win32"
    ? join(installDir, "node_modules", ".bin", "audit-code.cmd")
    : join(installDir, "node_modules", ".bin", "audit-code");
}

// `npm publish --dry-run` can leak dry-run flags, registry overrides, and auth
// tokens into child npm invocations. The packaged smoke flow needs a real
// tarball and a clean install, so we intentionally strip npm_config_* overrides
// plus publish credentials before forcing dry-run back off.
function createIsolatedNpmEnv(env = process.env) {
  const nextEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey.startsWith("npm_config_") ||
      normalizedKey === "node_auth_token" ||
      normalizedKey === "npm_token"
    ) {
      continue;
    }
    nextEnv[key] = value;
  }
  // Explicitly force dry-run off in case npm reads it from another source.
  nextEnv.npm_config_dry_run = "false";
  nextEnv.NPM_CONFIG_DRY_RUN = "false";
  nextEnv.NPM_CONFIG_LOGLEVEL = env.NPM_CONFIG_LOGLEVEL ?? (verbose ? "notice" : "warn");
  return nextEnv;
}

function assertPackagedContract(packMetadata) {
  assert.equal(
    Array.isArray(packMetadata.files),
    true,
    "npm pack --json did not return a tarball file list.",
  );
  const packagedPaths = new Set(packMetadata.files.map((entry) => entry.path));
  const missingPaths = requiredPackagedPaths.filter(
    (requiredPath) => !packagedPaths.has(requiredPath),
  );

  if (missingPaths.length > 0) {
    throw new Error(
      `Packed tarball ${packMetadata.filename ?? "(unknown filename)"} is missing required shipped paths: ${missingPaths.join(", ")}. Rerun npm run build and npm pack --dry-run to inspect the packaged file list before retrying the smoke script.`,
    );
  }
}

// Exercise the actual shipped executor with its installed dependencies, not
// the checkout's dist or an injected parser. A separate fixture avoids changing
// the full-flow smoke's review-question assumptions.
async function assertPackagedParserCoverage(installDir) {
  const installedPackage = join(installDir, "node_modules", "audit-tools");
  const executor = join(installedPackage, "dist", "audit", "orchestrator", "graphEnrichmentExecutor.js");
  const { runGraphEnrichmentExecutor } = await import(pathToFileURL(executor).href);
  const fixture = await mkdtemp(join(tmpdir(), "audit-code-packed-parsers-"));
  const root = join(fixture, "repo");
  const cacheRoot = join(fixture, "cache");
  try {
    await Promise.all([mkdir(root), mkdir(cacheRoot)]);
    const files = {
      "parcel.py": "import packing\n",
      "packing.py": "label = 'hello'\n",
      "page.html": '<link rel="stylesheet" href="theme.css">\n',
      "theme.css": '@import "base.css";\n',
      "base.css": "body { color: navy; }\n",
    };
    await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(root, name), content)));
    const { updated } = await runGraphEnrichmentExecutor({
      repo_manifest: { files: Object.keys(files).map(path => ({ path })) },
      graph_bundle: { graphs: {} },
    }, { root, cacheRoot });
    const marker = updated.analyzer_capability;
    assert.equal(marker.coverage, "findings", JSON.stringify(marker));
    const graph = updated.graph_bundle;
    const allEdges = [...graph.graphs.imports, ...graph.graphs.references];
    for (const [id, from, to, kind] of [
      ["python", "parcel.py", "packing.py", "py-import"],
      ["html", "page.html", "theme.css", "html-resource"],
      ["css", "theme.css", "base.css", "css-import"],
    ]) {
      const row = marker.analyzers.find(entry => entry.id === id);
      assert.equal(row?.resolution, "bundled", JSON.stringify(row));
      assert.ok(row.edges_added > 0, JSON.stringify(row));
      assert.ok(graph.analyzers_used.includes(id), id);
      assert.ok(allEdges.some(edge => edge.from === from && edge.to === to && edge.kind === kind), kind);
    }
    assert.deepEqual((await readdir(root)).sort(), Object.keys(files).sort());
    assert.deepEqual(await readdir(cacheRoot), []);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

async function main() {
  const smokeStart = Date.now();
  let stepStart;
  log.step("start");
  const installDir = await mkdtemp(join(tmpdir(), "audit-code-packed-install-"));

  try {
    await writeFile(
      join(installDir, "package.json"),
      JSON.stringify(
        {
          name: "audit-code-packed-install-smoke",
          private: true,
          type: "module",
        },
        null,
        2,
      ),
    );

    stepStart = Date.now();
    log.step("resolve packaged tarball");
    // One tarball serves both packaged smokes (scripts/shared/smoke-tarball.mjs): the
    // shared pack step produces it, this smoke reuses it while it is still current and
    // packs for itself otherwise, so a standalone run never depends on gate order.
    const { tarballPath, metadata: packMetadata, packed } = resolveSmokeTarball();
    const tarballFilename = packMetadata.filename;
    assertPackagedContract(packMetadata);
    log.detail(`${packed ? "packed" : "reused"} ${tarballPath}`);
    log.elapsed("resolve packaged tarball", stepStart);

    stepStart = Date.now();
    log.step("npm install from tarball");
    await runCommand(
      platformCommand("npm"),
      ["install", "--no-package-lock", tarballPath],
      {
        cwd: installDir,
        env: createIsolatedNpmEnv(),
        liveOutput: liveCommandOutput,
        label: "npm install --no-package-lock <tarball>",
        failureHint:
          "Confirm the tarball exists on disk, the inherited npm publish env was stripped, and rerun with AUDIT_CODE_VERBOSE=1 if the install stalls or the registry config looks wrong.",
      },
    );
    const auditCodeCommand = installedAuditCodeCommand(installDir);
    const packagedPromptPath = join(
      installDir,
      "node_modules",
      "audit-tools",
      "skills",
      "audit-code",
      "audit-code.prompt.md",
    );
    log.elapsed("npm install from tarball", stepStart);

    stepStart = Date.now();
    log.step("prompt-path check");
    const promptPathOutput = (
      await runCommand(auditCodeCommand, ["prompt-path"], { cwd: installDir })
    ).stdout.trim();
    assert.equal(promptPathOutput, packagedPromptPath);
    assert.equal((await stat(promptPathOutput)).isFile(), true);
    assert.match(await readFile(promptPathOutput, "utf8"), /\/audit-code/);
    log.elapsed("prompt-path check", stepStart);

    stepStart = Date.now();
    log.step("--version check");
    const versionOutput = (
      await runCommand(auditCodeCommand, ["--version"], { cwd: installDir })
    ).stdout.trim();
    assert.equal(versionOutput, packageVersion);
    log.elapsed("--version check", stepStart);

    stepStart = Date.now();
    log.step("installed bundled parser coverage");
    await assertPackagedParserCoverage(installDir);
    log.elapsed("installed bundled parser coverage", stepStart);

    await withTempRepo("audit-code-packaged-smoke-", async (root) => {
      await runEnsurePhase({ runCommand, auditCodeCommand, root, log });
      await runInstallPhase({
        runCommand,
        auditCodeCommand,
        root,
        log,
        expectedPromptSourcePath: packagedPromptPath,
      });
      await runAuditFlowPhase({
        runCommand,
        auditCodeCommand,
        root,
        log,
      });
    });

    log.success(
      `Validated tarball ${tarballFilename}, packaged install bootstrap surfaces, bundled parser coverage, and the next-step/submit/present_report audit flow. Total elapsed: ${Math.round((Date.now() - smokeStart) / 1000)}s.`,
    );
  } finally {
    // The tarball is deliberately left in the shared pack cache — it is the artifact
    // the sibling packaged smoke installs, and it lives outside the repo.
    await rm(installDir, { recursive: true, force: true });
  }
}

await main();
