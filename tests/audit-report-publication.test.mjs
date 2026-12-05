import assert from "node:assert/strict";
import fs, { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("source report publication and custody", async t => {
  const fixture = await mkdtemp(join(fileURLToPath(new URL("../", import.meta.url)), ".audit-report-pair-"));
  const account = os.userInfo();
  // Windows ignores mkdir's POSIX mode. The checkout and TEMP can inherit
  // writable entries for other principals, so create the synthetic account
  // home under the real account profile's private inheritance instead.
  const privateParent = process.platform === "win32" ? await realpath(account.homedir) : fixture;
  const home = await mkdtemp(join(privateParent, ".audit-report-pair-home-"));
  if (privateParent !== fixture) t.after(async () => {
    assert.equal(dirname(await realpath(home)), privateParent);
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  const { register } = await import("tsx/esm/api");
  const unregister = register({ tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)) });
  t.after(async () => {
    unregister();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(fixture, { recursive: true, force: true });
  });

  const paths = await import("../src/shared/io/auditToolsPaths.ts");
  const shared = await import("../src/shared/index.ts");
  const { hashContent } = shared;
  const { renderAuditReportMarkdown } = await import("../src/audit/reporting/synthesis.ts");
  const { promoteFinalAuditReport, isWorkingDirFullyPromoted, readWorkingAuditNavigationGraph } =
    await import("../src/audit/io/artifacts.ts");
  const { hashArtifactValue } = await import("../src/shared/artifactFreshness.ts");
  const { auditNavigationGraphPath } = await import("../src/audit/io/navigationGraph.ts");
  const { cleanupStaleArtifactsDir } = await import("../src/audit/cli/cleanup.ts");
  const { markRunEnded, rollOverFinishedRun } = await import("../src/audit/io/rollover.ts");
  const { cmdResynthesize } = await import("../src/audit/cli/resynthesizeCommand.ts");
  const { buildTerminalStep } = await import("../src/audit/cli/nextStepHelpers.ts");
  const { deriveAuditState } = await import("../src/audit/orchestrator/state.ts");
  const { reportPublicationReceiptPath, readVerifiedReportPublication, withReportPublicationHold } =
    await import("../src/audit/io/reportPublication.ts");
  const { resolveInputPaths } = await import("../src/remediate/steps/nextStep.ts");
  const { resolveIntakeStep } = await import("../src/remediate/steps/intakeResolver.ts");
  const { intakePaths, readSourceManifest } = await import("../src/remediate/intake.ts");

  const json = (path, data) => writeFile(path, JSON.stringify(data));
  const readJson = async path => JSON.parse(await readFile(path, "utf8"));
  const absent = path => assert.rejects(stat(path), { code: "ENOENT" });
  const promote = (artifactsDir, options) => promoteFinalAuditReport({ artifactsDir }, { warn() {}, ...options });
  const doc = "fixture standalone document";
  const version = "audit-tools/question-review/v1";
  const plan = { schema_version: version, snapshot_id: "synthetic", inventory: [], questions: [], omissions: [], lens_decisions: [] };
  const report = {
    contract_version: "audit-tools/audit-findings/v2", audit_read: null,
    summary: { finding_count: 0, work_block_count: 0, severity_breakdown: {}, audited_file_count: 0, excluded_file_count: 0, runtime_validation_status_breakdown: {} },
    coherence_trace: { normalized_items: [], components: [] },
    findings: [], work_blocks: [], work_block_seams: [],
    question_review: { ...plan, completion: "complete", findings: [], consolidations: [], accepted: [], adjudications: [], evidence: [] },
  };
  const feedback = JSON.stringify({ task_id: "synthetic", instruction_clarity: "clear", suggestions: ["Test the paired render."], severity: "info" });
  async function workRun(name, question = false) {
    const root = join(fixture, name);
    const working = paths.auditArtifactsDir(root);
    await mkdir(working, { recursive: true });
    await json(join(working, "audit_state.json"), { status: "complete" });
    if (question) {
      await json(join(working, "review_plan.json"), plan);
      await json(join(working, "review_session.json"), {
        schema_version: "audit-tools/question-review-session/v1", run_id: "question-review-synthetic",
      });
      await json(paths.auditFindingsPath(working), report);
      await writeFile(paths.auditReportPath(working), renderAuditReportMarkdown(report));
    }
    return { root, working };
  }

  await t.test("terminal cleanup recovers an interrupted marker write but preserves unrelated bytes", async () => {
    const { root, working } = await workRun("terminal-short-write");
    const marker = { status: "not_started" };
    const receipt = { state_sha256: hashContent(JSON.stringify(marker)), snapshot_record: null };
    const temp = join(working, ".audit_state.json.123.1d32d60c-6a66-4aa1-8e98-7ee33037b003.tmp");
    await json(join(working, "audit_state.json"), marker);
    await json(join(working, "cleanup-terminal-sweep.json"), receipt);
    const options = { repositoryRoot: root, terminalOnly: true };
    await writeFile(temp, "unexpected unrelated bytes");
    await assert.rejects(cleanupStaleArtifactsDir(working, options), /Unexpected terminal sweep entry/);
    assert.equal(await readFile(temp, "utf8"), "unexpected unrelated bytes");
    const intended = JSON.stringify({ ...marker, cleanup_terminal_sweep: { version: 1, ...receipt } }, null, 2) + "\n";
    await writeFile(temp, intended.slice(0, 42));
    assert.equal((await cleanupStaleArtifactsDir(working, { ...options, dryRun: true })).action, "dry-run");
    assert.equal(await readFile(temp, "utf8"), intended.slice(0, 42));
    assert.equal((await cleanupStaleArtifactsDir(working, options)).action, "deleted");
    await absent(working);
  });

  function pairPaths(working) {
    return [
      paths.auditReportPath(working), paths.promotedAuditReportPath(working),
      paths.promotedAuditFindingsPath(working), reportPublicationReceiptPath(working),
    ];
  }
  const pairBytes = working => Promise.all(pairPaths(working).map(path => readFile(path)));
  async function intake(root, input) {
    return resolveIntakeStep({
      root, artifactsDir: paths.remediationArtifactsDir(root), inputResolution: await resolveInputPaths(root, input),
      loaderCommand: cmd => cmd, randomRunId: () => "fixture",
      collectStartingPointPrompt: () => "Choose a standalone input.",
      synthesizeIntakePrompt: () => "Review the fixture source.",
      collectIntakeClarificationsPrompt: () => "Fixture clarifications.",
    });
  }
  const ackPaths = root => intakePaths(paths.remediationArtifactsDir(root));
  async function acknowledge(root) {
    const { discoveredInputOffer, discoveredInputAck } = ackPaths(root);
    const offer = await readJson(discoveredInputOffer);
    const { toPromptPathToken } = await import("../src/shared/tooling/exec.ts");
    await json(discoveredInputAck, { status: "confirmed", ...offer, path: toPromptPathToken(offer.path) });
    return offer;
  }

  await t.test("interrupted canonical copy hides a mixed pair, invalidates an older acknowledgement, and admits retry without touching explicit input", async () => {
    const { working, root } = await workRun("interrupted");
    await json(paths.auditFindingsPath(working), { revision: "A" });
    await writeFile(paths.auditReportPath(working), "Markdown A");
    assert.equal((await promote(working)).archived, true);
    await intake(root);
    const offered = await acknowledge(root);
    assert.equal(offered.path, paths.promotedAuditFindingsPath(working));

    // Findings have the same bytes; their digest alone must not keep the old offer alive.
    await writeFile(paths.auditReportPath(working), "Markdown B");
    const result = await promote(working, { copy: async (from, to, options) => {
      if (from === paths.auditFindingsPath(working)) throw new Error("fixture interrupted between member copies");
      return cp(from, to, options);
    } });
    assert.equal(result.archived, false);
    assert.equal(await readVerifiedReportPublication(working), undefined);
    assert.deepEqual((await resolveInputPaths(root)).existing, []);
    await intake(root);
    await absent(ackPaths(root).discoveredInputAck);
    assert.equal(await readJson(ackPaths(root).discoveredInputOffer), null);

    const standalone = join(root, "manual.md");
    await writeFile(standalone, doc);
    await intake(root, standalone);
    assert.equal((await readSourceManifest(ackPaths(root).sourceManifest)).created_from, "input");
    assert.deepEqual((await resolveInputPaths(root, standalone)).existing, [standalone]);
    await writeFile(join(root, "audit-report.md"), doc);
    assert.deepEqual((await resolveInputPaths(root)).existing, [join(root, "audit-report.md")]);

    assert.equal((await promote(working)).archived, true);
    assert.equal(await isWorkingDirFullyPromoted(working), true);
    const pair = await readVerifiedReportPublication(working);
    assert.equal(pair.markdown.toString(), "Markdown B");
    assert.equal(hashContent(pair.findings), offered.sha256);
    assert.notEqual(pair.receiptSha256, offered.publication_sha256);
  });

  await t.test("interrupted copy of different findings leaves canonical Markdown B beside findings A, never a default", async () => {
    const { working, root } = await workRun("different-findings");
    await writeFile(paths.auditReportPath(working), "Markdown A");
    await json(paths.auditFindingsPath(working), { revision: "A" });
    assert.equal((await promote(working)).archived, true);
    await intake(root);
    const oldOffer = await acknowledge(root);

    await writeFile(paths.auditReportPath(working), "Markdown B");
    await json(paths.auditFindingsPath(working), { revision: "B" });
    assert.equal((await promote(working, { copy: async (from, to, options) => {
      if (from === paths.auditFindingsPath(working)) throw new Error("fixture did not copy findings B");
      await cp(from, to, options);
    } })).archived, false);
    assert.equal(await readFile(paths.promotedAuditReportPath(working), "utf8"), "Markdown B");
    assert.deepEqual(await readJson(paths.promotedAuditFindingsPath(working)), { revision: "A" });
    assert.equal(await readVerifiedReportPublication(working), undefined);
    assert.deepEqual((await resolveInputPaths(root)).existing, []);
    assert.equal((await intake(root)).step.step_kind, "collect_starting_point");
    await absent(ackPaths(root).discoveredInputAck);

    assert.equal((await promote(working)).archived, true);
    assert.equal((await intake(root)).step.step_kind, "confirm_auto_discovered_input");
    const current = await readJson(ackPaths(root).discoveredInputOffer);
    assert.notEqual(current.sha256, oldOffer.sha256);
    assert.notEqual(current.publication_sha256, oldOffer.publication_sha256);
    assert.deepEqual(await readJson(paths.promotedAuditFindingsPath(working)), { revision: "B" });
  });

  await t.test("public rerender updates working parity and the offer, refuses mismatched owner/input, and permits an ordinary first sweep", async tt => {
    const { working, root } = await workRun("resynthesize", true);
    assert.equal((await promote(working)).archived, true);
    await intake(root);
    const offer = await acknowledge(root);
    await intake(root);
    const manifest = await readSourceManifest(ackPaths(root).sourceManifest);
    assert.equal(manifest.sources[0].type, "structured_audit");
    assert.deepEqual(manifest.discovered_input, offer);
    const log = tt.mock.method(console, "log", () => {});
    const errors = tt.mock.method(console, "error", () => {});
    const originalExit = process.exitCode;
    tt.after(() => { process.exitCode = originalExit; });
    await writeFile(join(working, "agent-feedback.jsonl"), feedback);
    const initial = await pairBytes(working);
    const args = ["--root", root, "--artifacts-dir", working];
    const wrong = join(root, "wrong.json");
    await json(wrong, {});
    await cmdResynthesize([...args, "--input", wrong]);
    assert.equal(process.exitCode, 1);
    assert.deepEqual(await pairBytes(working), initial);
    await writeFile(join(working, ".fold-receipt.json"), "{}");
    await cmdResynthesize(args);
    assert.deepEqual(await pairBytes(working), initial);
    await rm(join(working, ".fold-receipt.json"));
    await json(join(working, "review_plan.json"), { ...plan, snapshot_id: "other" });
    await cmdResynthesize(args);
    assert.deepEqual(await pairBytes(working), initial);
    assert.equal(errors.mock.calls.length, 3);
    await json(join(working, "review_plan.json"), plan);

    process.exitCode = originalExit;
    await cmdResynthesize(args);
    assert.equal(process.exitCode, originalExit);
    assert.equal(log.mock.calls.length, 1);
    const updated = await pairBytes(working);
    assert.notDeepEqual(updated[0], initial[0]);
    assert.deepEqual(updated[0], updated[1]);
    assert.deepEqual(updated[2], initial[2]);
    assert.notDeepEqual(updated[3], initial[3]);

    await intake(root);
    await absent(ackPaths(root).discoveredInputAck);
    const newest = await readJson(ackPaths(root).discoveredInputOffer);
    assert.equal(newest.path, offer.path);
    assert.equal(newest.sha256, offer.sha256);
    assert.notEqual(newest.publication_sha256, offer.publication_sha256);
    assert.equal(await isWorkingDirFullyPromoted(working), true);
    assert.deepEqual(await pairBytes(working), updated);
    assert.equal((await cleanupStaleArtifactsDir(working, { repositoryRoot: root })).action, "deleted");
    await absent(paths.auditReportPath(working));
    assert.deepEqual(await readFile(paths.promotedAuditFindingsPath(working)), updated[2]);
  });

  await t.test("a failed public receipt commit cannot succeed or admit the old managed offer", async tt => {
    const { working, root } = await workRun("rerender-failure", true);
    assert.equal((await promote(working)).archived, true);
    assert.equal((await intake(root)).step.step_kind, "confirm_auto_discovered_input");
    const oldOffer = await acknowledge(root);
    const receipt = reportPublicationReceiptPath(working);
    const initial = await pairBytes(working);
    await writeFile(join(working, "agent-feedback.jsonl"), feedback);
    const rename = fs.rename;
    const fault = tt.mock.method(fs, "rename", async (from, to) => {
      if (to === receipt) throw new Error("fixture: receipt rename interrupted");
      return rename(from, to);
    });
    const output = tt.mock.method(console, "log", () => {});
    const errors = tt.mock.method(console, "error", () => {});
    const originalExit = process.exitCode;
    syncBuiltinESMExports();
    try {
      await cmdResynthesize(["--root", root, "--artifacts-dir", working]);
      assert.equal(process.exitCode, 1);
      assert.equal(output.mock.calls.length, 0);
      assert.match(errors.mock.calls[0].arguments[0], /receipt rename interrupted/u);
    } finally {
      process.exitCode = originalExit;
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await readVerifiedReportPublication(working), undefined);
    const partial = await pairBytes(working);
    assert.deepEqual(partial[3], initial[3]);
    assert.notDeepEqual(partial[0], initial[0]);
    assert.deepEqual(partial[0], partial[1]);
    assert.equal(await isWorkingDirFullyPromoted(working), false);
    assert.deepEqual(await pairBytes(working), partial);
    assert.equal((await intake(root)).step.step_kind, "confirm_auto_discovered_input");
    await absent(ackPaths(root).discoveredInputAck);
    const fallback = await readJson(ackPaths(root).discoveredInputOffer);
    assert.equal(fallback.path, paths.auditFindingsPath(working));
    assert.equal(fallback.sha256, oldOffer.sha256);
    assert.equal((await promote(working)).archived, true);
    assert.equal(await isWorkingDirFullyPromoted(working), true);
  });

  await t.test("ended refresh advances a committed pair; a new advisory graph does not block rollover", async () => {
    const { working, root } = await workRun("ended-refresh", true);
    const bundle = { review_plan: plan, audit_findings: report };
    const terminal = await buildTerminalStep({ root, sourceRoot: root, artifactsDir: working },
      bundle, { ...deriveAuditState(bundle), status: "complete" }, "");
    assert.equal(terminal.kind, "complete");
    assert.equal(terminal.finalReportPath, paths.promotedAuditReportPath(working));
    const previous = await readVerifiedReportPublication(working);
    assert.deepEqual(await readJson(join(working, "run-ended.json")), {});
    const repoName = "repo_manifest.json";
    const graphName = "graph_bundle.json";
    const repo = { repository: { name: "fixture" }, generated_at: "fixture",
      files: [{ path: "program.ts", language: "typescript", hash: hashContent("fixture source"), size_bytes: 14 }] };
    const graph = { graphs: {} };
    await json(join(working, repoName), repo);
    await json(join(working, graphName), graph);
    await json(join(working, "artifact_metadata.json"), { artifacts: {
      [repoName]: { revision: 1, content_hash: hashArtifactValue(repoName, repo) },
      [graphName]: { revision: 1, content_hash: hashArtifactValue(graphName, graph), dependency_revisions: { [repoName]: 1 } },
    } });
    assert.match(await readWorkingAuditNavigationGraph(working), /program\.ts/u);
    await absent(auditNavigationGraphPath(dirname(working)));
    assert.equal(await isWorkingDirFullyPromoted(working), false, "terminal verification still owns archive graph parity");
    await writeFile(join(working, "agent-feedback.jsonl"), feedback);
    const before = await pairBytes(working);
    assert.equal(await isWorkingDirFullyPromoted(working), false);
    assert.deepEqual(await pairBytes(working), before);
    assert.equal(await rollOverFinishedRun(working), true);
    const current = await readVerifiedReportPublication(working);
    assert.notDeepEqual(current.markdown, previous.markdown);
    assert.deepEqual(current.findings, previous.findings);
    assert.notEqual(current.receiptSha256, previous.receiptSha256);
    assert.deepEqual((await resolveInputPaths(root)).existing, [paths.promotedAuditFindingsPath(working)]);
    await absent(paths.auditReportPath(working));
    await absent(auditNavigationGraphPath(dirname(working)));
    assert.deepEqual(await readJson(join(working, graphName)), graph);
  });

  await t.test("read-only and first sweeps refuse uncommitted pairs; legacy and authorized tails remain eligible", async () => {
    const { working, root } = await workRun("uncommitted");
    await json(paths.auditFindingsPath(working), { revision: "A" });
    await writeFile(paths.auditReportPath(working), "Markdown A");
    assert.equal((await promote(working)).archived, true);
    const receipt = reportPublicationReceiptPath(working);
    await rm(receipt);
    for (const missing of [true, false]) {
      if (!missing) await json(receipt, { version: 1, markdown_sha256: "mismatch" });
      assert.equal(await isWorkingDirFullyPromoted(working), false);
      assert.equal((await cleanupStaleArtifactsDir(working, { repositoryRoot: root })).action, "skipped");
      await markRunEnded(working);
      assert.equal(await rollOverFinishedRun(working), false);
      assert.deepEqual((await resolveInputPaths(root)).existing, []);
      assert.equal(await readFile(paths.auditReportPath(working), "utf8"), "Markdown A");
      if (missing) await absent(receipt);
      else assert.deepEqual(await readJson(receipt), { version: 1, markdown_sha256: "mismatch" });
    }

    await json(join(working, "run-ended.json"), { sweep_ready: true });
    await rm(paths.auditReportPath(working));
    assert.equal(await rollOverFinishedRun(working), true);
    await absent(paths.auditFindingsPath(working));

    const legacy = await workRun("legacy");
    await writeFile(paths.auditReportPath(legacy.working), "Legacy");
    assert.equal((await promote(legacy.working)).archived, true);
    await absent(reportPublicationReceiptPath(legacy.working));
    assert.equal(await isWorkingDirFullyPromoted(legacy.working), true);
    await markRunEnded(legacy.working);
    assert.equal(await rollOverFinishedRun(legacy.working), true);
    assert.deepEqual((await resolveInputPaths(legacy.root)).existing, []);
  });

  await t.test("a sibling publisher waits for destination ownership; another canonical parent does not", async () => {
    const { working } = await workRun("siblings");
    const sibling = join(dirname(working), "sibling");
    const independent = (await workRun("independent")).working;
    await mkdir(sibling);
    for (const [dir, id] of [[working, "A"], [sibling, "B"], [independent, "C"]]) {
      await writeFile(paths.auditReportPath(dir), id);
      await json(paths.auditFindingsPath(dir), { id });
    }
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const first = promote(working, { copy: async (from, to, opts) => {
      if (from === paths.auditFindingsPath(working)) {
        paused.resolve();
        await resume.promise;
      }
      await cp(from, to, opts);
    } });
    await paused.promise;
    let siblingCopied = false;
    const second = promote(sibling, { copy: async (from, to, opts) => {
      siblingCopied = true;
      await cp(from, to, opts);
    } });
    try {
      assert.equal((await promote(independent)).archived, true);
      assert.equal(siblingCopied, false);
    } finally {
      resume.resolve();
      await Promise.all([first, second]);
    }
    assert.equal(siblingCopied, true);
    const latest = await readVerifiedReportPublication(working);
    assert.equal(latest.markdown.toString(), "B");
    assert.deepEqual(JSON.parse(latest.findings.toString()), { id: "B" });
  });

  await t.test("a legitimate sibling publication supersedes a waiting first cleanup", async tt => {
    const { working, root } = await workRun("waiting-cleanup");
    const sibling = join(dirname(working), "sibling");
    await mkdir(sibling);
    for (const [dir, id] of [[working, "A"], [sibling, "B"]]) {
      await writeFile(paths.auditReportPath(dir), id);
      await json(paths.auditFindingsPath(dir), { id });
    }
    assert.equal((await promote(working)).archived, true);
    const previous = await readVerifiedReportPublication(working);
    const attempted = Promise.withResolvers();
    const siblingEntered = Promise.withResolvers();
    const releaseSibling = Promise.withResolvers();
    const write = fs.writeFile;
    const observed = tt.mock.method(fs, "writeFile", async (...args) => {
      if (basename(String(args[0])) === "audit-report-publication.lock" && args[2]?.flag === "wx") attempted.resolve();
      return write(...args);
    });
    let cleanup;
    const publishing = promote(sibling, { copy: async (from, to, options) => {
      if (from === paths.auditReportPath(sibling)) {
        siblingEntered.resolve();
        await releaseSibling.promise;
      }
      await cp(from, to, options);
    } });
    try {
      await Promise.race([siblingEntered.promise, publishing.then(() => {
        throw new Error("sibling publication resolved before acquiring destination custody");
      })]);
      syncBuiltinESMExports();
      cleanup = cleanupStaleArtifactsDir(working, { repositoryRoot: root });
      await Promise.race([attempted.promise, cleanup.then(() => {
        throw new Error("cleanup resolved before waiting on sibling custody");
      })]);
    } finally {
      releaseSibling.resolve();
      observed.mock.restore();
      syncBuiltinESMExports();
      await publishing;
    }
    assert.equal((await publishing).archived, true);
    assert.equal((await cleanup).action, "skipped");
    assert.equal(await readFile(paths.auditReportPath(working), "utf8"), "A");
    assert.deepEqual(await readJson(paths.auditFindingsPath(working)), { id: "A" });
    await absent(join(working, "cleanup-sweep.json"));
    const current = await readVerifiedReportPublication(working);
    assert.equal(current.markdown.toString(), "B");
    assert.deepEqual(JSON.parse(current.findings.toString()), { id: "B" });
    assert.notEqual(current.receiptSha256, previous.receiptSha256);
  });

  await t.test("a receipt change while taking custody blocks the first destructive transition", async tt => {
    const { working } = await workRun("cleanup-witness");
    await writeFile(paths.auditReportPath(working), "A");
    await json(paths.auditFindingsPath(working), { id: "A" });
    assert.equal((await promote(working)).archived, true);
    const attempted = Promise.withResolvers();
    const write = fs.writeFile;
    const observed = tt.mock.method(fs, "writeFile", async (...args) => {
      if (basename(String(args[0])) === "audit-report-publication.lock" && args[2]?.flag === "wx") attempted.resolve();
      return write(...args);
    });
    try {
      let pending;
      await withReportPublicationHold(working, async () => {
        syncBuiltinESMExports();
        pending = cleanupStaleArtifactsDir(working);
        await Promise.race([attempted.promise, pending.then(() => {
          throw new Error("cleanup resolved before it attempted publication ownership");
        })]);
        const receipt = reportPublicationReceiptPath(working);
        // Different receipt bytes even though both member digests still match.
        await write(receipt, (await readFile(receipt, "utf8")) + " ");
        assert.equal(await isWorkingDirFullyPromoted(working), true);
      });
      assert.equal((await pending).action, "skipped");
      assert.equal(await readFile(paths.auditReportPath(working), "utf8"), "A");
    } finally {
      observed.mock.restore();
      syncBuiltinESMExports();
    }
  });
});
