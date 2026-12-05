import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { discoverRepoRoot } from "../dist/shared/io/repoRoot.js";
import { discoverRepoRoot as discoverInstallerRoot } from "../wrapper/repo-root.mjs";
import { decideNextStep, phaseBoundaryToGate, resolveInputPaths } from "../dist/remediate/steps/nextStep.js";
import { writePathASeedFromFindings } from "../dist/remediate/steps/contractPipeline.js";
import { executionPlanPaths, readPlanSource } from "../dist/remediate/contractPipeline/executionPlan.js";
import { ensureRunSnapshot, removeRunSnapshot } from "../dist/audit/io/runSnapshot.js";
import { withExclusiveLifecycle } from "../dist/shared/io/processFileMutex.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const commit = (cwd, message) => git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
  "commit", "--no-gpg-sign", "-qm", message);
const put = (file, data) => writeFile(file, JSON.stringify(data));
const call = (cwd, bin, ...args) => execFileSync(process.execPath, [resolve(bin + ".mjs"), ...args],
  { cwd, encoding: "utf8", windowsHide: true, timeout: 25000 });

async function fixture(t, label) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "remediation-entry-" + label + "-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("#6 normal remediate ensure and verify-install agree on current Gemini command bytes", async t => {
  const root = await fixture(t, "gemini");
  assert.equal(JSON.parse(call(root, "remediate-code", "ensure", "--host", "antigravity")).action, "installed");
  const command = join(root, ".gemini", "commands", "remediate-code.toml");
  const canonical = await readFile(command, "utf8");
  await writeFile(command, canonical + "\n# changed fixture command\n");
  assert.throws(() => call(root, "remediate-code", "verify-install", "--host", "antigravity"), error => {
    const report = JSON.parse(error.stdout);
    assert.equal(report.status, "error");
    assert.ok(report.hosts.some(host => host.host === "antigravity" &&
      host.checks.some(check => check.id === "antigravity_command" && check.status === "error")));
    return true;
  });
  assert.equal(JSON.parse(call(root, "remediate-code", "ensure", "--host", "antigravity")).reason,
    "stale_host_asset:antigravity:command");
  assert.equal(await readFile(command, "utf8"), canonical);
  assert.equal(JSON.parse(call(root, "remediate-code", "verify-install", "--host", "antigravity")).status, "ok");
});

test("#8 installer and driver root agree beneath an artifact path with a nested Git marker", async t => {
  const root = await fixture(t, "root");
  git(root, "init", "--template=", "-q");
  const artifact = process.platform === "win32" ? ".AUDIT-Tools" : ".audit-tools";
  const nested = join(root, artifact, "nested");
  await mkdir(nested, { recursive: true });
  git(nested, "init", "--template=", "-q");
  assert.equal(discoverRepoRoot(nested), root);
  assert.equal(discoverInstallerRoot(nested), root);
  const installed = JSON.parse(call(nested, "remediate-code", "ensure", "--host", "antigravity"));
  assert.equal(installed.repo_root, root);
});

test("#17 guidance-only intake does not read a stale working report; selected reports fail closed", async t => {
  const root = await fixture(t, "guidance");
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const audit = join(root, ".audit-tools", "audit");
  const run = "question-review-stale";
  await mkdir(join(audit, "runs", run), { recursive: true });
  await put(join(audit, "review_session.json"), { schema_version: "audit-tools/question-review-session/v1", run_id: run });
  await put(join(audit, "runs", run, "host-accepted-results-ledger.json"), { reopens: [{
    reopen_id: "reopen", reason: "Fixture reopened", reopened_at: new Date().toISOString(),
    questions: [{ question_id: "q", revision_id: "rev", snapshot_id: "source", expected_submission_ids: ["answer"] }],
  }] });
  const stale = join(audit, "audit-findings.json");
  await put(stale, {});
  await assert.rejects(resolveInputPaths(root), /predates reopened review answers/);
  await assert.rejects(resolveInputPaths(root, stale), /predates reopened review answers/);
  const step = await decideNextStep({ root, artifactsDir, guidanceText: "Update the example wording." });
  assert.notEqual(step.status, "blocked");
  assert.doesNotMatch(await readFile(step.prompt_path, "utf8"), /predates reopened review answers/);
});

test("#29 question findings retain validated overlay membership without any mirrored row tag", async t => {
  const root = await fixture(t, "themes");
  const artifactsDir = join(root, "remediation");
  const report = join(root, "audit-findings.json");
  const finding = { id: "one", title: "Check output", category: "workflow", severity: "medium",
    confidence: "high", lens: "behavior", summary: "Test output.", affected_files: [] };
  const theme = { theme_id: "handoff", title: "Handoff", root_cause: "The paths diverge.",
    suggested_fix_pattern: "Use the same behavior.", finding_ids: ["one", "excluded"] };
  const payload = { contract_version: "audit-tools/audit-findings/v2", findings: [finding], themes: [theme] };
  await put(report, payload);
  await mkdir(executionPlanPaths(artifactsDir).directory, { recursive: true });
  await writePathASeedFromFindings(artifactsDir, report, payload);
  const source = await readPlanSource(artifactsDir);
  assert.equal(source.question_report, true);
  assert.equal(source.findings[0].theme_id, undefined);
  assert.deepEqual(source.advisory_themes, [{ ...theme, finding_ids: ["one"] }]);
});

test("#48 a pre-dispatch declined sibling does not waive the first phase gate", () => {
  const unit = (id, phase) => ({ id, phase_ordinal: phase, source_finding_ids: [],
    dependencies: [], allowed_files: [id + ".txt"] });
  const items = { base: { status: "resolved" }, declined: { status: "pending" }, current: { status: "pending" } };
  const state = { plan: { units: [unit("base", 0), unit("declined", 1), unit("current", 1)] }, items };
  assert.equal(phaseBoundaryToGate(state), 1);
  items.declined = { status: "ignored", completed_at: new Date().toISOString() };
  assert.equal(phaseBoundaryToGate(state), 1);
  items.declined.started_at = items.declined.completed_at;
  assert.equal(phaseBoundaryToGate(state), null);
});

test("quiet audit bootstrap leaves committed loader bytes intact before snapshot", async t => {
  const root = await fixture(t, "snapshot");
  git(root, "init", "--template=", "-q");
  const path = ".github/prompts/audit-code.prompt.md";
  await mkdir(dirname(join(root, path)), { recursive: true });
  const body = "Loader at the requested commit.\n";
  await writeFile(join(root, path), body);
  git(root, "add", path);
  commit(root, "Pinned loader fixture");
  const base = git(root, "rev-parse", "HEAD");
  assert.equal(call(root, "audit-code", "ensure", "--quiet"), "");
  assert.equal(git(root, "status", "--porcelain"), "");
  const artifactsDir = join(root, ".audit-tools", "audit");
  const stateHome = await fixture(t, "snapshot-state");
  const oldStateHome = process.env.AUDIT_CODE_STATE_DIR;
  process.env.AUDIT_CODE_STATE_DIR = stateHome;
  try {
    const snapshot = await ensureRunSnapshot(root, artifactsDir);
    assert.equal(git(snapshot.source_root, "rev-parse", "HEAD"), base);
    assert.equal(await readFile(join(snapshot.source_root, path), "utf8"), body);
  } finally {
    try {
      assert.deepEqual(await withExclusiveLifecycle(hold => removeRunSnapshot(artifactsDir, root, hold)), []);
    } finally {
      if (oldStateHome === undefined) delete process.env.AUDIT_CODE_STATE_DIR;
      else process.env.AUDIT_CODE_STATE_DIR = oldStateHome;
    }
  }
});


test("#25 unreported landing does not get attributed or reissued; #38 recovery retires old projections", async t => {
  const root = await fixture(t, "recover");
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const runId = "example-plan";
  const { ingestExecutionPlan, readCanonicalPlan, readExecutionIntent } =
    await import("../dist/remediate/contractPipeline/executionPlan.js");
  const { intakePaths } = await import("../dist/remediate/intake.js");
  const { StateStore } = await import("../dist/remediate/state/store.js");
  const { currentHostBoundaryState } = await import("../dist/remediate/state/runIdentity.js");
  const { ingestRemediationHostResults, prepareRemediationHostHandoff } =
    await import("../dist/remediate/steps/dispatch/hostHandoff.js");
  const { REMEDIATION_HOST_RESULT_CONTRACT_VERSION } = await import("../dist/remediate/steps/types.js");
  const { recoverIngestHostResults } = await import("../dist/remediate/steps/recoverIngest.js");
  const { contentSha256: hash, currentStepPath, currentPromptPath, deriveResultId, hashContent } = await import("../dist/shared/index.js");
  const paths = executionPlanPaths(artifactsDir);
  const intake = intakePaths(artifactsDir);
  await mkdir(paths.directory, { recursive: true });
  await mkdir(intake.dir, { recursive: true });
  await put(intake.intentCheckpoint, { schema_version: "intent-checkpoint/v1", confirmed_by: "host",
    confirmed_at: new Date().toISOString(), scope_summary: "Example text only", intent_summary: "Use new text" });
  git(root, "init", "--template=", "-q");
  await writeFile(join(root, "example.txt"), "old");
  await writeFile(join(root, "neighbor.txt"), "initial");
  git(root, "add", "example.txt", "neighbor.txt");
  commit(root, "Fixture before edit");
  const baseline = git(root, "rev-parse", "HEAD");

  const request = { id: "user-request", text: "Use new example text", source_paths: [] };
  await put(paths.source, { plan_id: runId, findings: [], request, audit_read: null, sources: [],
    intent: await readExecutionIntent(artifactsDir) });
  const fix = { id: "fix", title: "Fix text", description: "Use new text", source_finding_ids: [],
    requirement_ids: ["text"], dependencies: [], read_paths: ["example.txt"], allowed_files: ["example.txt"],
    required_tests: [], affected_interfaces: [], addresses_counterexample_ids: [] };
  const plan = {
    plan_id: runId, objective: request.text, non_goals: [], source_dispositions: [],
    requirements: [{ id: "text", description: "New example text", source_finding_ids: [], change_kind: "behavior_change",
      assertions: [{ kind: "positive", description: "New text", scope_paths: ["example.txt"] },
        { kind: "negative", description: "Old text is gone", scope_paths: ["example.txt"] }] }],
    units: [fix],
  };
  await put(paths.submission, { base_revision_sha256: null, plan });
  assert.deepEqual(await ingestExecutionPlan({ root, artifactsDir }), { changed: true, issues: [] });
  const canonical = await readCanonicalPlan(artifactsDir);
  const revision = canonical.revision_sha256;
  const review = { mode: "independent", reason: "Synthetic independent-answer fixture." };
  const reviewResults = {
    critique: { verdict: "approved", issues: [] }, critic: { counterexamples: [] },
    judge: { verdict: "approved", classifications: [], requirement_assessments: [
      { requirement_id: "text", verdict: "satisfied", evidence: ["New and old text checks cover the fixture."] }],
      disposition_assessments: [] },
  };
  const receipts = {};
  for (const [role, result] of Object.entries(reviewResults)) {
    const input = hash({ role, revision });
    const receipt = { revision_sha256: revision, role, input_sha256: input,
      provenance: { requirement: "independent", prompt_sha256: input, review, reviewed_content_hash: revision }, result };
    await put(paths.review(role).accepted, receipt);
    receipts[role] = hash(receipt);
  }
  const history = { counterexamples: [], accepted_ids: [], repair_rounds: 0 };
  await put(paths.history, history);
  await put(paths.approval, { revision_sha256: revision, judge_input_sha256: hash({ role: "judge", revision }),
    owner_decision_sha256: hash(null), risk_decision_sha256: hash(null), history_sha256: hash(history), review_sha256: receipts });
  const store = new StateStore(artifactsDir);
  const initial = currentHostBoundaryState({ status: "implementing", run_start_dirty: [], run_start_dirty_encoding: "git-z/v1",
    plan: { ...canonical.plan, request, review_revision_sha256: revision, findings: [], project_type: "unknown",
      candidate_closing_actions: ["none"] },
    items: { fix: { unit_id: "fix", status: "pending" } } });
  const opts = { root, artifactsDir, runId };
  const handoff = await prepareRemediationHostHandoff({ ...opts, baselineCommit: baseline, state: initial });
  const bound = { ...initial, host_handoff: handoff.handoff_record, conformance_review: handoff.conformance_review };
  await store.saveState(bound);
  const ingest = () => ingestRemediationHostResults({ ...opts, state: bound });
  let landed;
  await t.test("#25 report possible progress without attributing an unbound commit", async () => {
    assert.equal((await ingest()).issues[0].code, "submission_missing");

    await writeFile(join(root, "neighbor.txt"), "unrelated changes");
    git(root, "add", "neighbor.txt");
    commit(root, "Unrelated author");
    assert.equal((await ingest()).issues[0].code, "submission_missing");

    await writeFile(join(root, "example.txt"), "new");
    git(root, "add", "example.txt");
    commit(root, "Work landed before its result");
    landed = git(root, "rev-parse", "HEAD");
    const observed = await ingest();
    assert.equal(observed.issues[0].code, "submission_missing_head_changed");
    assert.equal(observed.state.items.fix.host_landed_commit, undefined);
    assert.equal(observed.accepted_count, 0);
    assert.equal(observed.pending_work_item_ids[0], "fix");
    assert.match(observed.issues[0].message, /do not guess/);
    const { renderImplementDispatchPrompt } = await import("../dist/remediate/steps/nextStep.js");
    const prompt = renderImplementDispatchPrompt(root, bound, {}, handoff, observed);
    assert.match(prompt, /do not delegate or redo those items/);
  });

  await t.test("#38 recover retirement independently of accepting a new result", async () => {
    const [item] = handoff.workload.work_items;
    const resultPath = resolve(root, item.result_path);
    await mkdir(dirname(resultPath), { recursive: true });
    await put(resultPath, { contract_version: REMEDIATION_HOST_RESULT_CONTRACT_VERSION,
      run_id: runId, work_item_id: item.id, prompt_sha256: item.prompt.sha256,
      result_id: deriveResultId(item.id, item.prompt.sha256), landed_commit: landed,
      obligation_evidence: [{ obligation_id: "text", evidence: ["example.txt contains the new text"] }] });

    const stale = { run_id: runId, step_kind: "dispatch_implement" };
    const publishOldStep = async () => {
      await mkdir(dirname(currentStepPath(artifactsDir)), { recursive: true });
      await put(currentStepPath(artifactsDir), stale);
      await writeFile(currentPromptPath(artifactsDir), "Run the old work item.");
    };
    await publishOldStep();
    const settled = await recoverIngestHostResults(opts);
    assert.equal(settled.accepted_count, 1, JSON.stringify(settled.issues));
    assert.equal((await store.loadState()).items.fix.host_landed_commit, landed);
    await assert.rejects(readFile(currentStepPath(artifactsDir)), { code: "ENOENT" });
    await assert.rejects(readFile(currentPromptPath(artifactsDir)), { code: "ENOENT" });
    // Crash after saving state but before retiring the dispatch.
    await publishOldStep();
    const retirement = join(artifactsDir, "recovery-step-retirement.json");
    await put(retirement, { run_id: runId, step_sha256: hashContent(JSON.stringify(stale)) });
    const retried = await recoverIngestHostResults(opts);
    assert.equal(retried.accepted_count, 0);
    assert.equal(retried.state_changed, false);
    await assert.rejects(readFile(currentStepPath(artifactsDir)), { code: "ENOENT" });
    await assert.rejects(readFile(currentPromptPath(artifactsDir)), { code: "ENOENT" });
    await assert.rejects(readFile(retirement), { code: "ENOENT" });
    // A later next-step must not be erased by an older retirement intent.
    const newer = { run_id: runId, step_kind: "review_wave_simplification" };
    await put(retirement, { run_id: runId, step_sha256: hashContent(JSON.stringify(stale)) });
    await put(currentStepPath(artifactsDir), newer);
    await recoverIngestHostResults(opts);
    assert.deepEqual(JSON.parse(await readFile(currentStepPath(artifactsDir), "utf8")), newer);
    await assert.rejects(readFile(retirement), { code: "ENOENT" });
  });
});
