import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateRunConsentUnlocked, readRunConsentUnlocked } from "../dist/shared/analyzerRunConsent.js";
import { archiveRunDiagnostics } from "../dist/audit/io/artifacts.js";
import { autoFixSkippedWithoutGrant, runAutoFixExecutor } from "../dist/audit/orchestrator/autoFixExecutor.js";

test("audit formatters publish snapshot proposals, never live writes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "audit-formatter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, ".audit-tools");
  const artifacts = join(output, "audit");
  await mkdir(artifacts, { recursive: true });
  const live = join(dir, "live");
  const snapshot = join(dir, "frozen");
  const bin = join(snapshot, "node_modules", "prettier", "bin");
  await mkdir(live);
  await mkdir(bin, { recursive: true });
  await writeFile(join(snapshot, ".prettierrc"), "{}");
  const source = "const x=1;\r\n";
  const formatted = "const x = 1;\r\n";
  await writeFile(join(live, "source.js"), source);
  await writeFile(join(snapshot, "source.js"), source);
  const bundle = { file_disposition: { files: [{ path: "source.js", status: "included" }] } };
  const options = { repositoryRoot: live, artifactsDir: artifacts, autoFix: { enabled: true } };
  const fake = `const fs = require("node:fs"); if (fs.readFileSync("source.js", "utf8") !== ${JSON.stringify(formatted)}) fs.writeFileSync("source.js", ${JSON.stringify(formatted)});`;
  await writeFile(join(bin, "prettier.cjs"), fake);
  const hash = input => createHash("sha256").update(input).digest("hex");

  // A bare invocation must not spawn a formatter at all.
  const noSnapshot = await runAutoFixExecutor(bundle, snapshot, { autoFix: options.autoFix });
  assert.match(noSnapshot.progress_summary, /no separate audit snapshot/);
  assert.equal(await readFile(join(snapshot, "source.js"), "utf8"), source);

  const prior = await runAutoFixExecutor(bundle, snapshot, { ...options, autoFix: { enabled: false } });
  const priorResult = prior.updated.auto_fixes_applied;
  assert.equal(priorResult.skip_reason, "not opted in");
  assert.equal(autoFixSkippedWithoutGrant(priorResult), true);
  // A durable grant can be reloaded independently of an older result.
  await updateRunConsentUnlocked(live, artifacts, {}, true);
  const durable = await readRunConsentUnlocked(live, artifacts);
  assert.equal(durable.auto_fix, true);
  assert.equal(durable.dry_run, false);
  const { skip_reason, ...legacySkip } = priorResult;
  assert.equal(autoFixSkippedWithoutGrant(legacySkip), true);
  assert.equal(autoFixSkippedWithoutGrant({ ...legacySkip, skip_reason: "dry run" }), false);
  assert.equal(autoFixSkippedWithoutGrant({ ...legacySkip, proposals: [] }), false);

  // Fault at repin, before the main fold can receive the successful result.
  const recordPath = join(artifacts, "run-snapshot.json");
  await writeFile(recordPath, "{}");
  await assert.rejects(runAutoFixExecutor(bundle, snapshot, options));
  const persistedBaseline = JSON.parse(await readFile(join(artifacts, "formatter-baseline.json"), "utf8"));
  assert.equal(persistedBaseline.run_id, durable.run_id);
  assert.equal(persistedBaseline.hashes["source.js"], hash(source));
  assert.equal(persistedBaseline.candidate.result.proposals.length, 1);
  assert.equal(await readFile(join(snapshot, "source.js"), "utf8"), formatted);
  await unlink(recordPath);
  // A retry must use the staged candidate, not depend on a working tool.
  await unlink(join(snapshot, ".prettierrc"));
  await writeFile(join(bin, "prettier.cjs"), "process.exitCode = 1;");
  const baselinePath = join(artifacts, "formatter-baseline.json");
  const stagedBaseline = await readFile(baselinePath, "utf8");
  await writeFile(join(snapshot, "source.js"), formatted + "// changed before recovery\n");
  await assert.rejects(runAutoFixExecutor(bundle, snapshot, options), /unfinished formatting changes/);
  assert.equal(await readFile(baselinePath, "utf8"), stagedBaseline);
  await writeFile(join(snapshot, "source.js"), formatted);
  const result = await runAutoFixExecutor(bundle, snapshot, options);
  assert.match(result.progress_summary, /without rerunning/);
  assert.deepEqual(result.updated.auto_fixes_applied.proposals, persistedBaseline.candidate.result.proposals);
  assert.equal(autoFixSkippedWithoutGrant(result.updated.auto_fixes_applied), false);
  assert.deepEqual(result.updated.auto_fixes_applied.executed_tools, ["prettier"]);
  assert.deepEqual(result.updated.auto_fixes_applied.proposals, [{
    path: "source.js",
    before_sha256: hash(source),
    formatted_sha256: hash(formatted),
    formatted_content_base64: Buffer.from(formatted).toString("base64"),
  }]);
  assert.equal(await readFile(join(live, "source.js"), "utf8"), source);

  // Promotion/rollover use the same archive walk; verify that cleanup can
  // consult the archived bytes, independent of the frozen working files.
  const formattedResult = JSON.stringify(result.updated.auto_fixes_applied);
  await writeFile(join(artifacts, "auto_fixes_applied.json"), formattedResult);
  assert.deepEqual((await archiveRunDiagnostics({ artifactsDir: artifacts })).lost, []);
  const archive = join(output, "archive");
  const [run] = await readdir(archive);
  assert.equal(await readFile(join(archive, run, "formatting-proposals.json"), "utf8"), formattedResult);
  assert.deepEqual((await archiveRunDiagnostics({ artifactsDir: artifacts }, { verifyOnly: true })).lost, []);
  assert.equal(await readFile(join(output, "audit-findings.json"), "utf8").catch(e => e.code), "ENOENT");

  // A formatter may modify its inputs before failing. No incomplete proposals escape.
  await writeFile(join(snapshot, ".prettierrc"), "{}");
  await writeFile(join(bin, "prettier.cjs"), fake + "process.exitCode = 1;");
  await writeFile(join(snapshot, "source.js"), source);
  const failed = await runAutoFixExecutor(bundle, snapshot, options);
  assert.deepEqual(failed.updated.auto_fixes_applied.failed_tools, ["prettier"]);
  assert.deepEqual(failed.updated.auto_fixes_applied.proposals, []);
  assert.equal(await readFile(join(snapshot, "source.js"), "utf8"), formatted);
  assert.equal(await readFile(join(live, "source.js"), "utf8"), source);

  // Without a complete candidate, a retry that cannot format the changed path
  // must not consume the baseline or claim completion.
  const interruptedBaseline = await readFile(baselinePath, "utf8");
  await unlink(join(snapshot, ".prettierrc"));
  await assert.rejects(runAutoFixExecutor(bundle, snapshot, options), /unfinished formatting changes/);
  assert.equal(await readFile(baselinePath, "utf8"), interruptedBaseline);
  assert.equal(await readFile(join(snapshot, "source.js"), "utf8"), formatted);
  await writeFile(join(snapshot, ".prettierrc"), "{}");

  // A successful zero-proposal run is settled, not confused with a skip.
  await writeFile(join(snapshot, "source.js"), source);
  await writeFile(join(bin, "prettier.cjs"), "");
  const clean = await runAutoFixExecutor(bundle, snapshot, options);
  assert.equal(autoFixSkippedWithoutGrant(clean.updated.auto_fixes_applied), false);
  assert.deepEqual(clean.updated.auto_fixes_applied.proposals, []);
  await writeFile(join(bin, "prettier.cjs"), "process.exitCode = 1;");
  const cleanResume = await runAutoFixExecutor(bundle, snapshot, options);
  assert.match(cleanResume.progress_summary, /Recovered 0 formatting proposal\(s\) without rerunning/);
});
