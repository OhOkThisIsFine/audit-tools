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
  assert.match(initial.instructionLines.join("\n"), /Execute these 2 independent perspective lane\(s\)/);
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
  assert.doesNotMatch(resumeText, /Perspective 1: result not received/);

  await deliver(1);
  const ready = await issueRound();
  assert.deepEqual(ready.workload.pending_perspectives, []);
  assert.deepEqual(ready.workload.judge, { ...judge, ready: true });
  assert.equal(await readFile(manifestPath, "utf8"), round);
  const readyText = ready.instructionLines.join("\n");
  assert.match(readyText, /nothing to execute here/);
  assert.doesNotMatch(readyText, /result not received/);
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
