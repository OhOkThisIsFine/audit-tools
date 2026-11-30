import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EXTERNAL_ANALYZER_CANDIDATES } from "../dist/shared/analyzers/candidates.js";
import { runExternalAnalyzer } from "../dist/shared/analyzers/acquisitionEngine.js";
import { isDegradedExternalAnalyzerStatus } from "../dist/shared/analyzers/types.js";
import { cmdImportExternalAnalyzer } from "../dist/audit/cli/importExternalAnalyzerCommand.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../audit-code.mjs", import.meta.url));

async function tempRoot(t, prefix) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, prefix));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith(prefix) && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test("external analyzer CLI rejects invalid report metadata without replacing existing results", async t => {
  const root = await tempRoot(t, "audit-external-import-");
  const artifacts = join(root, ".audit-tools", "audit");
  const source = join(root, "report.json");
  const persisted = join(artifacts, "external_analyzer_results.json");
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, "repo_manifest.json"), JSON.stringify({
    repository: {}, generated_at: "fixture", files: [{ path: "a.ts" }],
  }));
  const args = ["--root", root, "--artifacts-dir", artifacts, "--external-analyzer-results", source];
  const inScope = {
    id: "a", category: "example", severity: "info", path: "a.ts", summary: "Synthetic lead",
    provenance: { analyzer_id: "fixture", path: "a.ts", snippet_hash: "sample", comparison_fingerprint: "ignored" },
  };
  const valid = {
    tool: "fixture", generated_at: "fixture time",
    graph_edges: [{ from: "a.ts", to: "a.ts" }],
    ownership_roots: [{ root: "sample", paths: ["a.ts"] }],
    tool_statuses: [{ ignored: true }],
    results: [inScope, { ...inScope, id: "other", path: "b.ts" }],
  };
  await writeFile(source, JSON.stringify(valid));
  const outcome = JSON.parse((await exec(process.execPath, [cli, "import-external-analyzer", ...args],
    { cwd: root, windowsHide: true, timeout: 30000 })).stdout);
  assert.match(outcome.progress_summary, /Omitted 1 finding/);
  const baseline = await readFile(persisted, "utf8");
  assert.deepEqual(JSON.parse(baseline), [{
    tool: valid.tool, generated_at: valid.generated_at,
    graph_edges: valid.graph_edges, ownership_roots: valid.ownership_roots,
    results: [{ ...inScope, provenance: { analyzer_id: "fixture", path: "a.ts", snippet_hash: "sample" } }],
  }]);
  for (const [patch, diagnostic] of [
    [{ tool: 123 }, /metadata at tool:/],
    [{ generated_at: 123 }, /metadata at generated_at:/],
    [{ graph_edges: [{ from: "a.ts", to: 123 }] }, /metadata at graph_edges\.0\.to:/],
    [{ ownership_roots: [{ root: "sample", paths: [123] }] }, /metadata at ownership_roots\.0\.paths\.0:/],
    [{ results: [inScope, { ...inScope, summary: 123 }] }, /result at results\[1\]\.summary:/],
  ]) {
    await writeFile(source, JSON.stringify({ ...valid, ...patch }));
    await assert.rejects(cmdImportExternalAnalyzer(args), diagnostic);
    assert.equal(await readFile(persisted, "utf8"), baseline);
  }
});

test("only a complete pinned OSV findings exit clears calibration without a comparison receipt", async t => {
  const root = await tempRoot(t, "audit-osv-findings-");
  await exec("git", ["init", "-q"], { cwd: root, windowsHide: true, timeout: 5000 });
  const candidate = EXTERNAL_ANALYZER_CANDIDATES.find(({ id }) => id === "osv-scanner");
  const input = "package-lock.json";
  const lockfile = join(root, input);
  const pkg = {
    package: { name: "example", version: "1.0.0", ecosystem: "npm" },
    vulnerabilities: [{ id: "OSV-FIXTURE-1", summary: "Synthetic advisory" }],
    groups: [{ ids: ["OSV-FIXTURE-1"], aliases: ["OSV-FIXTURE-1"], max_severity: "8.1" }],
  };
  const source = { source: { path: lockfile, type: "lockfile" }, packages: [pkg] };
  const output = results => JSON.stringify({ results, experimental_config: { licenses: { summary: false, allowlist: false } } });
  const progress = [
    process.platform === "win32" ? "Starting filesystem walk for root: " + root.slice(0, 3) : "Starting filesystem walk for root: /",
    "Scanned " + lockfile + " file and found 365 packages",
    "End status: 0 dirs visited, 1 inodes visited, 1 Extract calls, 14.5211ms elapsed, 14.5211ms wall time",
  ].join("\n");
  const scan = (overrides, inputs = [input], tool = candidate) => runExternalAnalyzer(tool, root, {
    consentToken: { value: "offline fixture", tools: [candidate.id] },
    resolvedBinaries: { [candidate.id]: "test-osv-scanner" },
    run: async (argv, cwd) => {
      assert.equal(cwd, root);
      assert.deepEqual(argv.slice(0, 5), ["test-osv-scanner", "scan", "--format", "json", "--allow-no-lockfiles"]);
      assert.deepEqual(argv.slice(5), inputs.flatMap(path => ["-L", path]));
      return { status: 1, stdout: output([source]), stderr: progress, duration_ms: 0, ...overrides };
    },
  });
  assert.equal(isDegradedExternalAnalyzerStatus((await scan({ status: 0, stdout: output(null), stderr: "No package sources found" }, [])).status), false);

  await writeFile(lockfile, "{}");
  const complete = await scan();
  assert.equal(complete.status.status, "findings");
  assert.equal(complete.status.exit_code, 1);
  assert.equal(complete.status.findings_exit_is_complete, true);
  assert.equal(isDegradedExternalAnalyzerStatus(complete.status), false);
  assert.equal(isDegradedExternalAnalyzerStatus({ ...complete.status, scope_omitted_rows: 1 }), true);
  assert.equal(complete.status.comparison_fingerprint, undefined);
  assert.equal(complete.results.results[0].id, "osv:OSV-FIXTURE-1:example@1.0.0");
  assert.equal(complete.results.results[0].provenance?.comparison_fingerprint, undefined);
  assert.equal((await scan({ status: 0, stdout: output([]) })).status.status, "success");

  const invalid = [
    [{ status: 2 }, 1],
    [{ status: 127 }, 1],
    [{ status: null, signal: "SIGKILL" }, 1],
    [{ error: new Error("spawn failed") }, 0],
    [{ outputTruncated: { stdout: true, stderr: false } }, 1],
    [{ outputTruncated: { stdout: false, stderr: true } }, 1],
    [{ stdout: '{"results":[' }, 0],
    [{ stdout: output([]) }, 0],
    [{ stdout: output(null) }, 0],
    [{ stderr: progress + "\npackage extraction failed" }, 1],
    [{ stderr: progress.replace("365 packages", "0 packages") }, 1],
    [{ stdout: output([{ ...source, source: { ...source.source, type: ["lockfile"] } }]) }, 1],
    [{ stdout: output([{ ...source, packages: [pkg, {}] }]) }, 1],
    [{ stdout: output([{ ...source, packages: [{ ...pkg, groups: [...pkg.groups, { ids: [null] }] }] }]) }, 1],
    [{ stdout: output([{ ...source, packages: [{ ...pkg, vulnerabilities: [...pkg.vulnerabilities, { id: "OSV-FIXTURE-2" }] }] }]) }, 1],
    [{ stdout: output([{ ...source, packages: [pkg, { package: { name: "missing" }, vulnerabilities: pkg.vulnerabilities }] }]) }, 1],
    [{ status: 0, stdout: output([]), stderr: "No package sources found" }, 0],
  ];
  const expectPartial = ({ status, results }, count) => {
    assert.equal(isDegradedExternalAnalyzerStatus(status), true, JSON.stringify(status));
    assert.equal(status.findings_exit_is_complete, undefined);
    assert.equal(status.comparison_fingerprint, undefined);
    assert.equal(results.results.length, count);
  };
  for (const [overrides, count] of invalid) expectPartial(await scan(overrides), count);
  const mixed = await scan({ stdout: output([source, null]) });
  expectPartial(mixed, 1);
  assert.equal(mixed.status.status, "findings");
  assert.equal(mixed.status.dropped_rows, 1);
  expectPartial(await scan({}, [input], { ...candidate, spec: "2.5.0" }), 1);
  await writeFile(join(root, "yarn.lock"), "");
  expectPartial(await scan({}, [input, "yarn.lock"]), 1);
  const bothProgress = progress.replace("1 inodes visited, 1 Extract calls", "2 inodes visited, 2 Extract calls")
    .replace("End status:", "Scanned " + join(root, "yarn.lock") + " file and found 2 packages\nEnd status:");
  const both = await scan({ stderr: bothProgress, stdout: output([source, { ...source, source: { ...source.source, path: "yarn.lock" } }]) }, [input, "yarn.lock"]);
  assert.equal(both.status.findings_exit_is_complete, true);
  const oneFinding = await scan({ stderr: bothProgress }, [input, "yarn.lock"]);
  assert.equal(oneFinding.status.findings_exit_is_complete, true);
  assert.equal(oneFinding.status.exit_code, 1);
  assert.equal(oneFinding.results.results.length, 1);
  expectPartial(await scan({ stderr: bothProgress.replace("2 Extract calls", "1 Extract calls") }, [input, "yarn.lock"]), 1);
  expectPartial(await scan({ stderr: bothProgress.replace(join(root, "yarn.lock"), lockfile) }, [input, "yarn.lock"]), 1);
  expectPartial(await scan({ stderr: bothProgress + "\nOSV query transport failed" }, [input, "yarn.lock"]), 1);
});

test("Semgrep scans the frozen tree without its built-in exclusions but keeps Git scope", () => {
  const candidate = EXTERNAL_ANALYZER_CANDIDATES.find(({ id }) => id === "semgrep");
  const argv = candidate.buildArgv(["semgrep"], "/audit/frozen", { localRules: "/audit/rules" });
  assert.ok(argv.includes("--x-ignore-semgrepignore-files"));
  assert.ok(!argv.includes("--no-git-ignore"));
  assert.deepEqual(argv.slice(-3), ["--config", "/audit/rules", "/audit/frozen"]);
});
