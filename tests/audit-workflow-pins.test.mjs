import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  prepareConceptualDispatch,
  resolveConceptualReviewSettings,
} from "../dist/audit/cli/conceptualDispatch.js";
import { handleDesignReviewBranch, tryConsumeSubmission } from "../dist/audit/cli/nextStepHelpers.js";
import { readAuditReviewBinding } from "../dist/audit/cli/auditReviewBindings.js";
import { closeDispatchedLaneOutcomes, GATE_LANES, laneSubmissionPath, recordDispatchedLanes } from "../dist/audit/cli/laneSubmissions.js";
import { commitFold, createFoldTransaction, recoverFoldReceipt } from "../dist/audit/cli/foldTransaction.js";
import { foldReceiptPath } from "../dist/audit/io/foldReceiptPath.js";
import { renderAuditReportMarkdown } from "../dist/audit/reporting/synthesis.js";
import { readSubmissionLedger } from "../dist/shared/submission/submissionLedger.js";
import { EXECUTOR_REGISTRY } from "../dist/audit/orchestrator/executors.js";
import { decideNextStep, findObligation, PRIORITY } from "../dist/audit/orchestrator/nextStep.js";

const confirmedAt = "2026-11-28T12:00:00Z";
const asCheckpoint = answeredAt => ({
  confirmed_at: confirmedAt,
  lens_selection: { include: ["behavior"] },
  design_review: { answered_at: answeredAt, conceptual_depth: "deep", perspectives: 2 },
});

test("conceptual settings honor only this confirmation and disclose ignored settings", () => {
  const bound = resolveConceptualReviewSettings({ intent_checkpoint: asCheckpoint("2026-11-28T12:00:00.000Z") });
  assert.equal(bound.conceptual_depth, "deep");
  assert.equal(bound.perspectives, 2);
  assert.equal(bound.reuse_notice, "_Confirmed intent at 2026-11-28T12:00:00Z: +behavior; conceptual depth deep._");
  assert.equal(bound.ignored_review_notice, undefined);

  const stale = resolveConceptualReviewSettings({ intent_checkpoint: asCheckpoint("2026-11-27T12:00:00Z") });
  assert.equal(stale.conceptual_depth, "shallow");
  assert.equal(stale.perspectives, undefined);
  assert.equal(stale.reuse_notice, undefined);
  assert.match(stale.ignored_review_notice, /belongs to an earlier confirmation/);
  assert.match(stale.ignored_review_notice, /NOT in force for this run/);

  const absent = resolveConceptualReviewSettings({});
  assert.equal(absent.conceptual_depth, "shallow");
  assert.equal(absent.ignored_review_notice, undefined);
});

test("deep dispatch binds independent context and resumes only pending perspectives in one round", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-workflow-pins-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const graphPath = join(root, "review-map.json");
  const graphBytes = JSON.stringify({ fixture: "Bound navigation context" });
  await writeFile(graphPath, graphBytes);
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");

  const bundle = { intent_checkpoint: asCheckpoint(confirmedAt) };
  const settings = resolveConceptualReviewSettings(bundle);
  const artifactsDir = join(root, "audit");
  const issueRound = () => prepareConceptualDispatch({
    artifactsDir,
    sourceRoot: root,
    bundle,
    settings,
    graphLookup: { path: graphPath, command: "audit-code review-graph --path REPO_RELATIVE_PATH" },
  });

  const initial = await issueRound();
  assert.equal(initial.deep, true);
  const { pending_perspectives: all, judge } = initial.workload;
  assert.equal(all.length, 2);
  assert.equal(judge.ready, false);
  const initialText = initial.instructionLines.join("\n");
  assert.match(initialText, /Execute these 2 independent perspective lane\(s\)/);
  assert.match(initialText, /Do not dispatch the judge yet\. Run next-step/);
  assert.ok(!initialText.replaceAll("\\", "/").includes(judge.prompt_path.replaceAll("\\", "/")));
  assert.ok(!initial.writePaths.includes(judge.result_path));
  assert.equal(await readAuditReviewBinding(artifactsDir, GATE_LANES.design_review_conceptual), undefined);
  const judgeEvents = async () => (await readSubmissionLedger(artifactsDir))
    .filter(event => event.lane === GATE_LANES.design_review_conceptual);
  assert.deepEqual(await judgeEvents(), []);
  const evidencePath = initial.readPaths.find(path => path.endsWith("design-review-shared-evidence.md"));
  assert.ok(evidencePath, "Publish shared evidence as separately readable bound context");
  const evidenceHash = digest(await readFile(evidencePath));

  const envelopes = [];
  for (const lane of all) {
    const prompt = await readFile(lane.prompt_path, "utf8");
    assert.match(prompt, /Required independent review/);
    assert.ok(prompt.includes(digest(graphBytes)));
    assert.ok(prompt.includes(evidenceHash));
    assert.ok(prompt.includes(lane.result_path.replaceAll("\\", "/")) || prompt.includes(lane.result_path));
    const promptSha = prompt.match(/"prompt_sha256": "([a-f0-9]{64})"/)?.[1];
    assert.ok(promptSha);
    envelopes.push({
      contract_version: "review-submission/v1", prompt_sha256: promptSha,
      review: { mode: "independent", reason: "Synthetic independent context fixture." },
      result: { findings: [] },
    });
  }
  assert.notEqual(envelopes[0].prompt_sha256, envelopes[1].prompt_sha256);
  const judgeText = await readFile(judge.prompt_path, "utf8");
  assert.match(judgeText, /independent judge and final reviewer/);
  assert.ok(judgeText.includes(evidenceHash));
  for (const lane of all) assert.ok(judgeText.includes(lane.lane_id));
  const manifestPath = initial.artifactPaths.conceptual_round_manifest;
  const round = (await readFile(manifestPath, "utf8"));

  async function deliver(index) {
    const resultPath = all[index].result_path;
    await mkdir(dirname(resultPath), { recursive: true });
    await writeFile(resultPath, JSON.stringify(envelopes[index]));
  }

  await deliver(0);
  const resumed = await issueRound();
  assert.deepEqual(resumed.workload.pending_perspectives, [all[1]]);
  assert.deepEqual(resumed.workload.judge, judge);
  assert.equal(await readFile(manifestPath, "utf8"), round);
  assert.ok(resumed.readPaths.includes(all[0].result_path), "Judge still needs the delivered result");
  const resumeText = resumed.instructionLines.join("\n");
  assert.match(resumeText, /1 of 2 perspective lane\(s\).*reusing/);
  assert.match(resumeText, /1 still-pending independent perspective lane\(s\)/);
  assert.match(resumeText, /Do not dispatch the judge yet\. Run next-step/);
  assert.deepEqual(await judgeEvents(), []);
  assert.doesNotMatch(resumeText, /Perspective 1: result not received/);

  await deliver(1);
  const ready = await issueRound();
  assert.deepEqual(ready.workload.pending_perspectives, []);
  assert.deepEqual(ready.workload.judge, { ...judge, ready: true });
  assert.equal(await readFile(manifestPath, "utf8"), round);
  const readyText = ready.instructionLines.join("\n");
  assert.match(readyText, /nothing to execute here/);
  assert.match(readyText, /Execute ONE \*\*independent judge\*\*/);
  assert.doesNotMatch(readyText, /result not received/);
  assert.deepEqual(ready.shortfall.outstanding, []);
  assert.ok(ready.writePaths.includes(judge.result_path));
  assert.equal((await readAuditReviewBinding(artifactsDir, GATE_LANES.design_review_conceptual)).promptPath, judge.prompt_path);
  assert.deepEqual((await judgeEvents()).map(event => event.kind), ["dispatched", "prompt_bound", "expected"]);
});

test("conceptual judge delivery follows the emitted binding through refusal, replay, and shallow transition", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-judge-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactsDir = join(root, "audit");
  const bundle = { intent_checkpoint: asCheckpoint(confirmedAt), design_assessment: {} };
  const settings = resolveConceptualReviewSettings(bundle);
  const lane = GATE_LANES.design_review_conceptual;
  const issue = (reReviewSection, depth = "deep") => prepareConceptualDispatch({
    artifactsDir, sourceRoot: root, bundle, settings: { ...settings, conceptual_depth: depth }, reReviewSection,
  });
  const ledger = async () => (await readSubmissionLedger(artifactsDir)).filter(event => event.lane === lane);
  const rows = async () => (await ledger()).filter(event => event.kind === "dispatched");
  async function envelope(promptPath, result) {
    const prompt_sha256 = (await readFile(promptPath, "utf8")).match(/"prompt_sha256": "([a-f0-9]{64})"/)?.[1];
    assert.ok(prompt_sha256);
    return { contract_version: "review-submission/v1", prompt_sha256, review: { mode: "independent", reason: "Synthetic independent fixture." }, result };
  }
  async function submit(slot, value) {
    await mkdir(dirname(slot), { recursive: true });
    await writeFile(slot, JSON.stringify(value));
  }
  function report(events) {
    return renderAuditReportMarkdown({
      findings: [], work_blocks: [],
      summary: { finding_count: 0, work_block_count: 0, severity_breakdown: {}, audited_file_count: 0, excluded_file_count: 0 },
    }, { submission_ledger: events });
  }

  const makeReady = async reReviewSection => {
    const pending = await issue(reReviewSection);
    assert.equal(pending.workload.judge.ready, false);
    assert.equal(await readAuditReviewBinding(artifactsDir, lane), undefined,
      "a deferred round clears any previous ready deep or shallow judge binding");
    for (const perspective of pending.workload.pending_perspectives) {
      await submit(perspective.result_path, await envelope(perspective.prompt_path, { findings: [] }));
    }
    return issue(reReviewSection);
  };
  const first = await makeReady();
  await issue();
  assert.equal((await rows()).length, 1, "same-binding re-poll does not redispatch");
  const firstJudge = first.workload.judge;
  const second = await makeReady("Synthetic revised review scope.");
  const secondJudge = second.workload.judge;
  assert.equal(firstJudge.result_path, secondJudge.result_path, "artifact route is stable");
  assert.notEqual(firstJudge.prompt_path, secondJudge.prompt_path);
  const [a, b] = await rows();
  assert.equal(a.submission_id, b.submission_id);
  assert.notEqual(a.round_id, b.round_id);
  assert.notEqual(a.delivery_observation_id, b.delivery_observation_id);

  const invalid = await envelope(secondJudge.prompt_path, {});
  await submit(secondJudge.result_path, await envelope(firstJudge.prompt_path, {}));
  await handleDesignReviewBranch({ artifactsDir }, bundle, {}, createFoldTransaction());
  assert.equal((await ledger()).filter(row => row.kind === "rejected").at(-1).delivery_observation_id, null, "stale binding is not credited");

  await submit(secondJudge.result_path, invalid);
  await handleDesignReviewBranch({ artifactsDir }, bundle, {}, createFoldTransaction());
  assert.equal((await ledger()).filter(row => row.kind === "rejected").at(-1).delivery_observation_id, b.delivery_observation_id);
  assert.ok(report(await ledger()).includes(`round \`${a.round_id}\`: 0 of 1 delivered (not_run 1)`));
  assert.ok(report(await ledger()).includes(`round \`${b.round_id}\`: 1 of 1 delivered (findings 1)`));

  const valid = await envelope(secondJudge.prompt_path, {
    round_id: b.round_id, findings: [], candidate_dispositions: [], final_finding_shares: [],
  });
  await submit(secondJudge.result_path, valid);
  const tx = createFoldTransaction();
  const consumed = await handleDesignReviewBranch({ artifactsDir }, bundle, {}, tx);
  assert.equal(consumed.action, "continue");
  assert.equal(tx.staged[0].deliveryObservationId, b.delivery_observation_id);

  let holdChecks = 0;
  await assert.rejects(commitFold(artifactsDir, consumed.bundle, tx, async () => {
    if (++holdChecks === 2) throw new Error("fixture interrupted after receipt");
  }), /fixture interrupted after receipt/);
  const receiptPath = foldReceiptPath(artifactsDir);
  const receipt = await readFile(receiptPath, "utf8");
  assert.equal(JSON.parse(receipt).applied[0].deliveryObservationId, b.delivery_observation_id);
  // Change the active binding before applying the persisted acceptance; the
  // receipt (not the then-current binding) owns attribution.
  const shallow = await issue(undefined, "shallow");
  assert.equal(shallow.deep, false);
  const shallowRow = (await rows()).at(-1);
  assert.equal(shallowRow.round_id, undefined);
  assert.notEqual(shallowRow.delivery_observation_id, b.delivery_observation_id);
  assert.equal(await recoverFoldReceipt(artifactsDir, async () => {}), true);
  await writeFile(receiptPath, receipt);
  assert.equal(await recoverFoldReceipt(artifactsDir, async () => {}), true);
  const acceptance = (await ledger()).filter(event => event.kind === "accepted");
  assert.equal(acceptance.length, 1);
  assert.equal(acceptance[0].delivery_observation_id, b.delivery_observation_id);
  assert.equal(acceptance[0].acceptance_id, JSON.parse(receipt).applied[0].acceptanceId);
  assert.match(report(await ledger()), /gate lanes: 0 of 1 delivered \(not_run 1\)/);

  const strip = ({ delivery_observation_id: ignored, ...row }) => row;
  const legacyA = (await ledger()).filter(event => event.round_id === a.round_id).map(strip);
  const legacyB = (await ledger()).filter(event => event.kind === "prompt_bound" && event.round_id === b.round_id).map(strip);
  assert.match(report([...legacyA, strip(acceptance[0])]), /1 of 1 delivered/);
  assert.match(report([...legacyA, ...legacyB, strip(acceptance[0])]), /0 of 1 delivered \(unknown 1\)/);
  assert.match(report([...legacyA, ...legacyB, b, acceptance[0]]), /0 of 1 delivered \(unknown 1\)/);

  // Ordinary lanes keep their ID-only dispatch and observation behavior.
  const ordinary = GATE_LANES.analyzer_consent;
  await recordDispatchedLanes(artifactsDir, a.run_id, [ordinary], "ordinary-first");
  await recordDispatchedLanes(artifactsDir, a.run_id, [ordinary], "ordinary-second");
  const ordinarySlot = laneSubmissionPath(artifactsDir, ordinary);
  await submit(ordinarySlot, []);
  assert.equal((await tryConsumeSubmission(artifactsDir, ordinary)).status, "ok");
  await closeDispatchedLaneOutcomes(artifactsDir, { lanes: [ordinary] });
  const ordinaryEvents = (await readSubmissionLedger(artifactsDir)).filter(event => event.lane === ordinary);
  assert.deepEqual(ordinaryEvents.map(event => [event.kind, event.delivery_observation_id]), [["dispatched", undefined], ["lane_outcome", undefined]]);
  assert.match(report(ordinaryEvents), /ordinary-first`: 1 of 1 delivered \(clean 1\)/);

  // An unapplied staging conflict records the staged binding, never the
  // replacement at the same path or the binding that is active at cleanup.
  const shallowSlot = laneSubmissionPath(artifactsDir, lane);
  await submit(shallowSlot, await envelope(shallow.artifactPaths.conceptual_prompt, { findings: [] }));
  const pending = createFoldTransaction();
  assert.equal((await tryConsumeSubmission(artifactsDir, lane, pending)).status, "ok");
  const replacement = await makeReady("Synthetic third revision.");
  await submit(shallowSlot, await envelope(replacement.workload.judge.prompt_path, {}));
  await commitFold(artifactsDir, consumed.bundle, pending, async () => {});
  const superseded = (await ledger()).filter(event => event.kind === "rejected").at(-1);
  assert.equal(superseded.delivery_observation_id, shallowRow.delivery_observation_id);
  assert.match(superseded.message, /newer one arrived/);
});

test("next-step priority selects an actionable obligation with exactly one registered executor", () => {
  assert.equal(new Set(PRIORITY).size, PRIORITY.length);
  for (const id of PRIORITY) {
    assert.equal(EXECUTOR_REGISTRY.filter(entry => entry.obligation_ids.includes(id)).length, 1, id);
  }
  const manifest = { id: "repo_manifest", state: "missing" };
  const disposition = { id: "file_disposition", state: "missing" };
  assert.equal(findObligation([disposition, manifest]), manifest);
  assert.equal(findObligation([disposition, { ...manifest, state: "satisfied" }]), disposition);

  const unstarted = decideNextStep({}, { emitStaleness: false });
  assert.equal(unstarted.selected_obligation, manifest.id);
  assert.equal(unstarted.selected_executor, EXECUTOR_REGISTRY.find(entry => entry.obligation_ids.includes(manifest.id)).id);

  const saved = { status: "complete", obligations: [] };
  const complete = decideNextStep({ audit_state: saved }, { emitStaleness: false });
  assert.equal(complete.state, saved);
  assert.equal(complete.selected_obligation, null);
  assert.equal(complete.selected_executor, null);
});

test("systemic waves consume a frozen evidence agenda independently of side findings", async () => {
  const { runSystemicChallengeExecutor: run, systemicChallengeSchemaForBundle: schema,
    systemicReviewInputRevision: revision } = await import("../dist/audit/orchestrator/systemicChallengeExecutor.js");
  const { systemicChallengeLane } = await import("../dist/audit/cli/laneSubmissions.js");
  const { renderSecondOrderAdversaryPrompt: render } = await import("../dist/audit/systemic/secondOrderAdversaryPrompt.js");
  const prompt = bundle => render({
    round: bundle.systemic_challenge.rounds.length + 1, metrics: bundle.systemic_challenge.metrics,
    bundle, submissionPath: "bound.json", evidencePaths: [],
  });
  const example = bundle => JSON.parse(prompt(bundle).match(/```json\r?\n([\s\S]*?)\r?\n```/)[1]);
  const policy = asCheckpoint(confirmedAt);
  const initial = { intent_checkpoint: policy };
  const checks = Array.from({ length: 7 }, (_, i) => ({
    id: `check-${i}`, claim: `Invariant ${i} holds in both workflows`,
    how: `Trace caller ${i}`, decision_effect: `If unsupported, preserve boundary ${i}`,
  }));
  const agenda = [{ id: "share-planner", question: "Share planning?",
    options: ["Keep separate", "Share the function", "Share the planner"],
    recommendation: "Try sharing the whole planner.", checks }];
  const opening = { phase: "discover", agenda, discovery_summary: "Compared planner ownership.", findings: [] };
  let bundle = run(initial).updated;
  assert.notEqual(bundle.systemic_challenge.status, "omitted");
  assert.match(prompt(bundle), /Build the decision agenda/);
  assert.equal(schema(bundle).safeParse(example(bundle)).success, true);
  assert.equal(schema(bundle).safeParse({ findings: [] }).success, false);
  assert.equal(schema(bundle).safeParse({ ...opening, agenda: [...agenda, agenda[0]] }).success, false);
  const original = bundle;
  bundle = run(bundle, opening, "discovery-hash").updated;
  assert.deepEqual(run(bundle, opening, "discovery-hash").updated.systemic_challenge, bundle.systemic_challenge);
  assert.notEqual(revision(bundle), revision(original));
  assert.notEqual(systemicChallengeLane(bundle.systemic_challenge.rounds), systemicChallengeLane([]));
  assert.equal(schema(bundle).safeParse(opening).success, false);
  assert.equal(schema(bundle).safeParse({ phase: "challenge", results: [], findings: [] }).success, false);
  for (let i = 0; i < checks.length; i++) {
    assert.equal(bundle.systemic_challenge.stop_reason, undefined, `must still be open before check ${i}`);
    const decision = bundle.systemic_challenge.decisions[0];
    assert.equal(decision.active_check_id, `check-${i}`);
    assert.doesNotMatch(prompt(bundle), /Build the decision agenda/);
    assert.equal(schema(bundle).safeParse(example(bundle)).success, true);
    if (i > 0) assert.match(prompt(bundle), new RegExp(`"focus": "Check whether caller ${i} owns persistence`));
    const final = i === checks.length - 1;
    const answer = { decision_id: "share-planner", check_id: `check-${i}`,
      outcome: final ? "decided" : "narrowed",
      evidence: [`planner.ts#caller${i}: boundary ${i} cannot be shared.`],
      conclusion: final ? "Keep the planners separate." : `Leave boundary ${i} separate; test the remaining case.`,
      ...(final ? {} : { next_check_id: `check-${i + 1}`, next_focus: `Check whether caller ${i + 1} owns persistence.` }) };
    const wave = result => ({ phase: "challenge", results: [result], findings: [] });
    assert.equal(schema(bundle).safeParse(wave({ ...answer, check_id: "unissued" })).success, false);
    if (!final) {
      assert.equal(schema(bundle).safeParse(wave({ ...answer, next_focus: agenda[0].question })).success, false);
      assert.equal(schema(bundle).safeParse(wave({ ...answer, next_check_id: "check-0" })).success, false);
      if (i > 0) {
        const old = decision.history[0];
        assert.equal(schema(bundle).safeParse(wave({ ...answer, conclusion: old.conclusion })).success, false);
        assert.equal(schema(bundle).safeParse(wave({ ...answer, evidence: old.evidence })).success, false);
      }
    }
    bundle = run(bundle, wave(answer), `hash-${i}`).updated;
  }
  assert.equal(bundle.systemic_challenge.stop_reason, "converged");
  assert.equal(bundle.systemic_challenge.converged, true);
  assert.equal(bundle.systemic_challenge.rounds.length, 8);
  assert.equal(schema(bundle).safeParse(opening).success, false);
  assert.equal(run(bundle).updated.systemic_challenge.stop_reason, "converged");
  const nonDecision = run(original, { ...opening, agenda: [] }).updated.systemic_challenge;
  assert.equal(nonDecision.stop_reason, "converged");

  const opened = run(original, opening).updated;
  const blocked = run(opened, { phase: "challenge", findings: [{
    id: "cleanup", title: "Avoid a redundant tree read", category: "systemic_improvement",
    lens: "performance", severity: "low", confidence: "high", summary: "Reuse the prior read.",
    evidence: ["planner.ts#readTree repeats an existing observation."], affected_files: [{ path: "planner.ts" }],
  }], results: [{
    decision_id: "share-planner", check_id: "check-0", outcome: "unresolved",
    evidence: ["resume state fixture is unavailable"], conclusion: "Need saved run state to distinguish identity rules.",
  }] }).updated.systemic_challenge;
  assert.equal(blocked.stop_reason, "unresolved");
  assert.equal(blocked.converged, false);
  assert.equal(blocked.findings.length, 1);
  assert.equal(blocked.decisions[0].active_check_id, undefined);
  const stopped = run(opened, { phase: "challenge", results: [], findings: [],
    stop: { forced: true, reason: "Independent reviewer unavailable." },
  }).updated.systemic_challenge;
  assert.equal(stopped.stop_reason, "host_forced");
  assert.equal(stopped.host_stop_reason, "Independent reviewer unavailable.");
  assert.equal(stopped.decisions[0].active_check_id, "check-0");

  const report = renderAuditReportMarkdown({
    findings: [], work_blocks: [],
    question_review: { completion: "complete", snapshot_id: "sample", questions: [], accepted: [],
      adjudications: [], evidence: [], lens_decisions: [], findings: [], consolidations: [], inventory: [], omissions: [] },
  }, { systemic_challenge: blocked });
  assert.match(report, /agenda is exhausted; the decisions marked unresolved/);
  assert.match(report, /resume state fixture is unavailable/);
});
