
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { mineGitHistory } from "../dist/shared/git.js";
import { runTrackedAsync } from "../dist/shared/tooling/exec.js";
import { installToCache } from "../dist/shared/tooling/analyzerDeps.js";
import { runAdmittedProjectTestCommand } from "../dist/shared/tooling/projectTestAdmission.js";
import { runExternalAnalyzer } from "../dist/shared/analyzers/acquisitionEngine.js";
import { ExternalAnalyzerToolStatusSchema } from "../dist/shared/analyzers/types.js";
import { pendingAnalyzerConsent } from "../dist/audit/orchestrator/hostInputPause.js";
import { renderAnalyzerConsentPrompt } from "../dist/audit/cli/prompts.js";
import { EXTERNAL_ANALYZER_CANDIDATES } from "../dist/shared/analyzers/candidates.js";
import { runExternalAnalyzerAcquisitionExecutor } from "../dist/audit/orchestrator/acquisitionExecutor.js";
import { runSyntaxResolutionExecutor } from "../dist/audit/orchestrator/syntaxResolutionExecutor.js";
import { cmdImportExternalAnalyzer } from "../dist/audit/cli/importExternalAnalyzerCommand.js";
import { qualifyReviewerCbmPage } from "../dist/audit/cli/reviewerCodebaseMemory.js";
import { getTreeSitterParser } from "../dist/audit/extractors/analyzers/treeSitter.js";
import { pythonRouterIdentities } from "../dist/audit/extractors/graphRouteSources.js";

async function fixture(t) {
  const base = await realpath(tmpdir());
  const pathname = await mkdtemp(join(base, "audit-mechanical-regression-"));
  t.after(async () => {
    const location = relative(base, await realpath(pathname));
    assert.ok(location.startsWith("audit-mechanical-regression-") && !location.includes(sep));
    await rm(pathname, { recursive: true, force: true });
  });
  return pathname;
}
function git(cwd, ...argv) {
  return execFileSync("git", ["-C", cwd, ...argv], { windowsHide: true, stdio: "pipe" });
}
const candidate = id => EXTERNAL_ANALYZER_CANDIDATES.find(row => row.id === id);
const actionlintVersion = () => candidate("actionlint").spec + "\nhttps://github.com/rhysd/actionlint\nbuilt with go1.25 compiler for windows/amd64\n";
const receipt = (overrides = {}) => ({ status: 0, stdout: "", stderr: "", argv: [], duration_ms: 0, ...overrides });

if (process.platform !== "win32") test("#1 an ordinary surviving POSIX group member prevents success even with closed stdio", async t => {
  const root = await fixture(t);
  const script = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},2000)'],{stdio:'ignore'}).unref()";
  const params = { cwd: root, timeout: 250 };
  const result = await runTrackedAsync([process.execPath, "-e", script], params);
  assert.equal(result.status, 0);
  assert.equal(result.error?.code, "ETIMEDOUT");
  assert.equal(result.cleanup?.root_exit_observed, true);
  assert.equal(result.cleanup?.stdio_incomplete, false);
  const stable = await runTrackedAsync([process.execPath, "-e", ""], { ...params, timeout: 2000 });
  assert.equal(stable.status, 0);
  assert.equal(stable.error, undefined);
});

if (process.platform !== "win32") test("#1 an admitted project suite also waits for silent POSIX descendants", async t => {
  const root = await fixture(t);
  await writeFile(join(root, "package.json"), '{"scripts":{"test":"node fixture.cjs"}}');
  await writeFile(join(root, "fixture.cjs"), "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:'ignore'}).unref()");
  const result = await runAdmittedProjectTestCommand(["npm", "test"], root, { timeoutMs: 700, sigkillGraceMs: 100 });
  assert.equal(result.admitted, true);
  assert.equal(result.timed_out, true);
  assert.notEqual(result.spawn_error, undefined);
});

test("#35 a timed-out install cannot borrow a zero root exit or a package directory", async t => {
  const cacheRoot = await fixture(t);
  const run = async (_args, cwd) => {
    const dir = join(cwd, "node_modules", "synthetic-analyzer");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), '{"name":"synthetic-analyzer","version":"1.0.0"}');
    return receipt({ error: Object.assign(new Error("owned install timed out"), { code: "ETIMEDOUT" }) });
  };
  const failed = await installToCache("synthetic-analyzer@1.0.0", { cacheRoot, run, log() {} });
  assert.deepEqual(failed, { ok: false, error: "owned install timed out" });
});

test("#30 a well-formed but truncated Lizard CSV is not a clean scan", async t => {
  const root = await fixture(t);
  const tool = candidate("lizard");
  const run = async argv => argv.includes("--version") ? receipt({ stdout: "1.8" }) :
    receipt({ outputTruncated: { stdout: true, stderr: false } });
  const outcome = await runExternalAnalyzer({ ...tool, detect: () => true }, root, { run });
  assert.equal(outcome.status.status, "failed");
  assert.match(outcome.status.error, /truncated/);
  assert.equal(outcome.status.scan_started, true);
  assert.deepEqual(outcome.results.results, []);
  const clean = await runExternalAnalyzer({ ...tool, detect: () => true }, root, { run: async () => receipt() });
  assert.equal(clean.status.status, "success");
});

test("#32 Actionlint resolution without discovered inputs is not a recorded scan", async t => {
  const root = await fixture(t);
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, ".github", "workflows", "test.yml"), "name: fixture\n");
  const outcome = await runExternalAnalyzerAcquisitionExecutor({}, root, {
    enabled: true, resolveExecutable: name => name === "actionlint" ? "actionlint" : null,
    fetch: async () => { throw new Error("fixture does not acquire tools"); },
    run: async argv => {
      assert.ok(argv.includes("--version") || argv.includes("-version"), "discovery failure must not launch the scan");
      return receipt({ stdout: actionlintVersion() });
    },
    analyzers: Object.fromEntries(EXTERNAL_ANALYZER_CANDIDATES.filter(x => x.id !== "actionlint").map(x => [x.id, "skip"])),
  });
  const row = outcome.updated.external_analyzer_acquisition.tool_statuses.find(x => x.tool === "actionlint");
  assert.equal(row.resolved, true);
  assert.equal(row.scan_started, false);
  assert.equal(ExternalAnalyzerToolStatusSchema.parse(row).scan_started, false);
  assert.match(outcome.progress_summary, /ran 0 tool\(s\)/);
});

test("#9 tsc receives the detected alternate root project on the normal syntax resolution executor", async t => {
  const root = await fixture(t);
  const localTool = join(root, "node_modules", "typescript", "bin");
  await mkdir(localTool, { recursive: true });
  await writeFile(join(localTool, "tsc"), [
    'if (process.argv.slice(2).join(" ") !== "--noEmit --project tsconfig.build.json") process.exit(2);',
    'console.log("some.ts(1,1): error TS2322: synthetic wrong type");',
    'process.exitCode=2;',
  ].join("\n"));
  await writeFile(join(root, "tsconfig.build.json"), "{}");
  await writeFile(join(root, "some.ts"), "const n: number = 'x';\n");
  const result = await runSyntaxResolutionExecutor({
    repo_manifest: { files: [{ path: "some.ts" }] },
    file_disposition: { files: [{ path: "some.ts", status: "included" }] },
  }, root, { analyzerConsent: { eslint: "declined" } });
  assert.equal(result.updated.external_analyzer_results[0].results[0].rule, "tsc");
  assert.match(result.updated.external_analyzer_results[0].results[0].summary, /synthetic wrong type/);
});

test("#10 retry deduplicates the same Actionlint observation when its comparison receipt changes", async t => {
  const root = await fixture(t);
  git(root, "init");
  const filepath = ".github/workflows/test.yml";
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, filepath), "name: fixture\n");
  const binary = join(root, "synthetic-actionlint");
  const oldPath = process.env.PATH;
  const gitPath = (await import("../dist/shared/tooling/exec.js")).resolveExecutableFile("git");
  assert.ok(gitPath, "the fixture requires Git to enumerate workflow files");
  if (process.platform === "win32") {
    process.env.PATH = dirname(gitPath);
  } else {
    // Git may share /usr/bin with optional Actionlint helpers on CI.
    // Only Git is needed for this fixture; keep the ambient helpers out of PATH.
    const gitOnlyPath = join(root, "git-only-path");
    await mkdir(gitOnlyPath);
    await symlink(gitPath, join(gitOnlyPath, "git"));
    process.env.PATH = gitOnlyPath;
  }
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const options = {
    enabled: true, resolveExecutable: name => name === "actionlint" ? binary : null,
    fetch: async () => { throw new Error("fixture does not acquire tools"); },
    run: async argv => argv.includes("--version") ? receipt({ stdout: actionlintVersion() }) :
      receipt({ status: 1, stdout: JSON.stringify([{ filepath, line: 1, kind: "fixture", message: "same observation" }]) }),
    analyzers: Object.fromEntries(EXTERNAL_ANALYZER_CANDIDATES.filter(x => x.id !== "actionlint").map(x => [x.id, "skip"])),
  };
  const bundle = { repo_manifest: { files: [{ path: filepath }] } };
  await writeFile(binary, "binary A");
  const prior = (await runExternalAnalyzerAcquisitionExecutor(bundle, root, options)).updated;
  const before = prior.external_analyzer_results[0].results[0].provenance.comparison_fingerprint;
  assert.ok(before);
  await writeFile(binary, "binary B");
  const after = (await runExternalAnalyzerAcquisitionExecutor(prior, root, options, ["actionlint"])).updated;
  const rows = after.external_analyzer_results[0].results;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provenance.comparison_fingerprint, after.external_analyzer_acquisition.tool_statuses.find(x => x.tool === "actionlint").comparison_fingerprint);
  assert.notEqual(rows[0].provenance.comparison_fingerprint, before);
});

test("#13 omitted import input is refused as missing, not read back from persisted output", async () => {
  await assert.rejects(cmdImportExternalAnalyzer(["node", "audit", "import-external-analyzer"]),
    /requires --external-analyzer-results <path> to a single analyzer report/);
});

test("#44 both streams reconstruct a UTF-8 character split across process pipe events", async t => {
  const root = await fixture(t);
  await writeFile(join(root, "package.json"), '{"scripts":{"test":"node fixture.cjs"}}');
  await writeFile(join(root, "fixture.cjs"), [
    "const bytes = Buffer.from([226,130,172]);",
    "process.stdout.write(bytes.subarray(0,1)); process.stderr.write(bytes.subarray(0,2));",
    "setTimeout(() => { process.stdout.write(bytes.subarray(1)); process.stderr.write(bytes.subarray(2)); }, 50);",
  ].join("\n"));
  const result = await runAdmittedProjectTestCommand(["npm", "test"], root, { timeoutMs: 10000 });
  assert.equal(result.admitted, true);
  assert.equal(result.exit_code, 0, result.output);
  assert.equal(result.truncated, false);
  assert.equal(result.output.includes("\uFFFD"), false);
  assert.equal(result.output.match(/\u20AC/gu)?.length, 2);
});

test("#31 Git history counts actual non-ASCII paths, preserving co-change and authorship", async t => {
  const root = await fixture(t);
  const path = "caf\u00e9.ts";
  git(root, "init");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "core.quotePath", "true");
  for (let i = 0; i < 2; i++) {
    await writeFile(join(root, path), String(i));
    await writeFile(join(root, "other.ts"), String(i));
    git(root, "add", "--", path, "other.ts");
    git(root, "commit", "-m", "fixture");
  }
  git(root, "commit", "--allow-empty", "-m", "empty");
  const history = await mineGitHistory(root, { minCoChangeCommits: 2 });
  assert.ok(history.churn.some(row => row.path === path && row.commits === 2));
  assert.ok(history.authorship.some(row => row.path === path && row.authors === 1));
  assert.ok(history.co_change.some(row => row.a === path && row.b === "other.ts" && row.commits === 2));
});

test("#50 clean Python parser retains a parenthesized multiline router binding", async () => {
  const parser = await getTreeSitterParser("python");
  assert.ok(parser, "installed Python grammar required");
  try {
    const routers = pythonRouterIdentities({
      "main.py": "from fastapi import APIRouter\nrouter = (\n  APIRouter()\n)\n@router.get('/fixture')\ndef read(): pass\n",
    }, new Map([["main.py", "main.py"]]), undefined, parser);
    assert.ok(routers.get("main.py")?.has("router"));
  } finally {
    parser.delete();
  }
});

test("lockfile-matched Node analyzer runs in installed-only mode without npm", async t => {
  const checkout = await fixture(t);
  const root = join(checkout, "snapshot");
  await mkdir(root);
  const files = { eslint: "bin/eslint.js", knip: "bin/knip.js", jscpd: "run-jscpd.js" };
  const lock = { packages: {} };
  const sharedInstall = await fixture(t);
  await mkdir(join(checkout, "node_modules"));
  const sharedModules = join(sharedInstall, "node_modules");
  for (const [id, entry] of Object.entries(files)) {
    const pkg = join(sharedModules, id);
    await mkdir(join(pkg, entry === "run-jscpd.js" ? "." : "bin"), { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name: id, version: "1.2.3", bin: { [id]: entry } }));
    await writeFile(join(pkg, entry), "");
    await symlink(pkg, join(checkout, "node_modules", id), process.platform === "win32" ? "junction" : "dir");
    lock.packages["node_modules/" + id] = { version: "1.2.3" };
  }
  await writeFile(join(root, "package-lock.json"), JSON.stringify(lock));
  await writeFile(join(checkout, "package-lock.json"), JSON.stringify(lock));
  for (const [id, entry] of Object.entries(files)) {
    const result = await runExternalAnalyzer({ ...candidate(id), detect: () => true,
      reportFile: undefined, parse: () => ({ items: [] }) }, root, {
      installedRepoRoot: checkout, consentToken: { value: "test", tools: [id], existingOnlyTools: [id] },
      run: async argv => {
        assert.equal(argv[0], process.execPath);
        assert.equal(argv[1], join(sharedModules, id, entry));
        return receipt();
      },
    });
    assert.equal(result.status.status, "success", result.status.error);
    assert.equal(result.status.version, "1.2.3");
    assert.equal(result.status.scan_started, true);
  }
  const coverage = await runExternalAnalyzer({ ...candidate("type-coverage"), detect: () => true }, root, {
    installedRepoRoot: checkout, consentToken: { value: "test", tools: ["type-coverage"], existingOnlyTools: ["type-coverage"] },
    run: async () => { assert.fail("missing run-only tool must not install or launch"); },
  });
  assert.equal(coverage.status.status, "not_resolved");
  assert.equal(candidate("type-coverage").defaultRun, false);
});


test("ordinary intake cannot acquire default runners or binaries without tool-specific permission", async t => {
  const root = await fixture(t);
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, ".github", "workflows", "test.yml"), "name: fixture\n");
  let fetches = 0;
  const options = {
    enabled: true, requireAcquisitionConsent: true, latestReleases: true, cacheDir: root,
    resolveExecutable: () => null,
    fetch: async () => { fetches++; throw Error("unexpected fetch"); },
    run: async () => { assert.fail("unresolved tool must not launch"); },
    analyzers: Object.fromEntries(EXTERNAL_ANALYZER_CANDIDATES.filter(x => x.id !== "actionlint").map(x => [x.id, "skip"])),
  };
  const outcome = await runExternalAnalyzerAcquisitionExecutor({}, root, options);
  assert.equal(fetches, 0);
  assert.equal(outcome.updated.external_analyzer_acquisition.tool_statuses.find(x => x.tool === "actionlint").status, "not_resolved");
  const lizard = await runExternalAnalyzer({ ...candidate("lizard"), detect: () => true }, root, options);
  assert.equal(lizard.status.status, "skipped", "explicit skip wins");
  const defaultLizard = await runExternalAnalyzer({ ...candidate("lizard"), detect: () => true }, root, { ...options, analyzers: undefined });
  assert.equal(defaultLizard.status.status, "not_resolved");
});
test("Codebase Memory retains usable rows from both continuable and uncontinuable partial pages", () => {
  const columns = ["a.name", "a.qualified_name", "a.file_path", "a.start_line", "a.end_line"];
  const rows = [["f", "module.f", "file.py", "1", "2"]];
  assert.deepEqual(qualifyReviewerCbmPage({ columns, rows, total: 1 }, columns, 1), { columns, rows, incomplete: true });
  assert.deepEqual(qualifyReviewerCbmPage({ columns, rows, has_more: true, next_cursor: "next" }, columns, 1),
    { columns, rows, incomplete: true, next_cursor: "next" });
  assert.deepEqual(qualifyReviewerCbmPage({ columns, rows, has_more: true, next_cursor: "same" }, columns, 1, "same"),
    { columns, rows, incomplete: true });
  assert.equal(qualifyReviewerCbmPage({ columns, rows, has_more: false }, columns, 1).incomplete, false);
  assert.throws(() => qualifyReviewerCbmPage({ columns, rows: [["malformed"]], total: 1 }, columns, 1), /usable graph page/);
});

test("partial Semgrep parse keeps valid rows and unknown rule coverage as separate facts", () => {
  const result = candidate("semgrep").parse(JSON.stringify({
    errors: [{ type: "PartialParsing", path: "partial.js", message: "fixture unsupported syntax" }],
    results: [{ path: "ok.js", check_id: "fixture", start: { line: 1 }, extra: { message: "retained positive" } }],
    paths: { scanned: ["ok.js"], skipped: [{ path: "partial.js" }] },
  }));
  assert.equal(result.measurement_failed, true);
  assert.equal(result.items[0].summary, "retained positive");
  assert.deepEqual(result.reported_coverage, { scanned: ["ok.js"], skipped: ["partial.js"] });
});
test("native consent offer separates installed execution from installation for applicable defaults", async t => {
  const root = await fixture(t);
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, ".github", "workflows", "test.yml"), "name: fixture\n");
  const analyzers = Object.fromEntries(EXTERNAL_ANALYZER_CANDIDATES.filter(row => row.id !== "actionlint").map(row => [row.id, "skip"]));
  const externalAcquisition = { enabled: true, requireAcquisitionConsent: true };
  assert.deepEqual(pendingAnalyzerConsent({ root, analyzers, externalAcquisition: { enabled: true } }), []);
  const pending = pendingAnalyzerConsent({ root, analyzers, externalAcquisition });
  assert.deepEqual(pending.map(row => row.id), ["actionlint"]);
  assert.deepEqual(pendingAnalyzerConsent({ root, analyzers, externalAcquisition: { ...externalAcquisition,
    consentToken: { value: "fixture", tools: ["actionlint"], existingOnlyTools: ["actionlint"] } } }), []);
  const prompt = renderAnalyzerConsentPrompt({ pending, decisionsPath: join(root, "choices.json"), continueCommand: "audit-code next-step" });
  assert.match(prompt, /"actionlint": "granted_existing"/);
  assert.match(prompt, /Ask explicitly before installing/);
});
