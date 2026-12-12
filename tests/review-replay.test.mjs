import assert from "node:assert/strict";
import test from "node:test";
import { buildQuestionPlanArtifacts } from "../dist/audit/orchestrator/questionPlanExecutor.js";
import { measurePurposeCoverage } from "../dist/audit/orchestrator/purposeCoverage.js";
import { replayReviewPlan, summarizePurposeArchive } from "../scripts/review-replay.mjs";

// Same dispatcher and dependency set, but distinct operations and distinct questions.
async function fixture() {
  const manifest = {
    repository: { name: "calendar" }, generated_at: "2026-11-30T00:00:00Z",
    files: [{ path: "entry.js", language: "javascript", size_bytes: 240, hash: "8".repeat(64) }],
  };
  const { updated } = await buildQuestionPlanArtifacts({
    repo_manifest: manifest,
    intent_checkpoint: { lens_selection: { include: ["behavior", "tests"] } },
    file_disposition: { files: [{ path: "entry.js", status: "included" }] },
    surface_manifest: { surfaces: [{ id: "entry", kind: "interface", entrypoint: "entry.js", exposure: "local" }] },
    critical_flows: { flows: [
      { id: "save", name: "Save", entrypoints: ["entry.js:2-6"], paths: ["entry.js"], concerns: [] },
      { id: "undo", name: "Undo", entrypoints: ["entry.js:8-12"], paths: ["entry.js"], concerns: [] },
    ] },
  }, { mode: "full" }, process.cwd());
  const plan = updated.review_plan;
  assert.equal(plan.questions.length, 4);
  return { plan, manifest };
}

test("paired replay shares a dispatcher read only within each operation and preserves every part", async () => {
  const { plan, manifest } = await fixture();
  const original = structuredClone({ plan, manifest });
  const result = replayReviewPlan(plan, manifest);
  assert.deepEqual({ plan, manifest }, original);
  assert.equal(result.baseline.groups.length, 4);
  assert.equal(result.baseline.source_bytes, 960);
  assert.equal(result.baseline.repeated_source_bytes, 720);
  assert.equal(result.shared.groups.length, 2);
  assert.equal(result.shared.source_bytes, 480);
  assert.equal(result.shared.repeated_source_bytes, 240);
  assert.equal(result.avoided_source_bytes, 480);
  const byId = new Map(plan.questions.map(q => [q.question_id, q]));
  for (const group of result.shared.groups) {
    assert.equal(group.source_bytes, 240);
    assert.deepEqual(group.questions.map(q => q.lens).sort(), ["behavior", "tests"]);
    assert.equal(new Set(group.questions.map(q => byId.get(q.question_id).inventory_item_ids[0])).size, 1);
  }
  for (const arm of [result.baseline, result.shared]) {
    const rows = arm.groups.flatMap(group => group.questions);
    assert.deepEqual(rows.map(q => q.question_id).sort(), [...byId.keys()].sort());
    for (const row of rows) {
      const q = byId.get(row.question_id);
      assert.equal(row.revision_id, q.revision_id);
      assert.equal(row.lens, q.lens);
      assert.deepEqual(row.part_ids, q.requested_parts.map(part => part.part_id));
    }
  }
  plan.questions.reverse();
  plan.inventory.reverse();
  assert.deepEqual(replayReviewPlan(plan, manifest), result);
});

test("partial replay exposes blocked questions and omissions without treating them as savings", async () => {
  const { plan, manifest } = await fixture();
  const blocked = plan.questions[0];
  blocked.plan_status = "blocked";
  blocked.plan_reason = "Waiting for evidence";
  plan.omissions.push({ surface_id: "missing", source_refs: [], reason: "Unknown entry" });
  const result = replayReviewPlan(plan, manifest);
  assert.deepEqual(result.omissions, plan.omissions);
  assert.deepEqual(result.skipped.map(q => q.question_id), [blocked.question_id]);
  assert.equal(result.baseline.groups.length, 3);
  assert.equal(result.shared.groups.length, 2);
  for (const arm of [result.baseline, result.shared]) {
    assert.ok(!arm.groups.flatMap(g => g.questions).some(q => q.question_id === blocked.question_id));
  }
});

test("evidence, promoted signals and distinct membership prevent context sharing", async () => {
  for (const change of [
    (q) => q.evidence_dependencies.push({ kind: "evidence", key: "prior", fingerprint: "proof" }),
    (q, plan) => { plan.signal_dispositions = [
      { signal_id: "signal", outcome: "promoted", question_id: q.question_id, reason: "Independent check" },
    ]; },
    (q) => q.source_dependencies.push({ kind: "membership", key: "entries", fingerprint: "changed" }),
  ]) {
    const { plan, manifest } = await fixture();
    const target = plan.questions[0];
    change(target, plan);
    const { shared } = replayReviewPlan(plan, manifest);
    assert.equal(shared.groups.length, 3);
    assert.ok(shared.groups.some(g => g.questions.length === 1 && g.questions[0].question_id === target.question_id));
  }
});

test("replay refuses stale snapshots, invalid sizes, duplicate identities and dangling references", async () => {
  const original = await fixture();
  for (const change of [
    (_p, m) => { m.files[0].hash = "9".repeat(64); },
    (_p, m) => { m.scope_index_key = "another-index"; },
    (_p, m) => { delete m.files[0].size_bytes; },
    (_p, m) => { m.files.push(m.files[0]); },
    p => { p.questions[0].snapshot_id = "stale"; },
    p => { p.questions[0].source_dependencies[0].fingerprint = "stale"; },
    p => { p.questions[0].source_dependencies = []; },
    p => { p.questions[0].inventory_item_ids = ["unknown"]; },
    p => { p.questions.push(p.questions[0]); },
    p => { p.inventory.push(p.inventory[0]); },
  ]) {
    const { plan, manifest } = structuredClone(original);
    change(plan, manifest);
    assert.throws(() => replayReviewPlan(plan, manifest), String(change));
  }
});

test("archive overlap counts each additional owner and retains disagreement on checked flows", () => {
  const regions = [{ path: "a", start_line: 1, end_line: 1 }];
  const inspection = measurePurposeCoverage({ a: "é\r\nx" },
    ["lead", "peer", "challenge"].map(owner => ({ owner, regions })));
  const archive = {
    snapshot: "frozen", final_inspection: inspection,
    purpose_trace_coverage: [
      { id: "save", checked_by: ["lead"], unresolved: [{ reviewer: "peer", reason: "Retry unclear" }] },
      { id: "undo", checked_by: [], unresolved: [], remaining_paths: [2] },
    ],
  };
  const result = summarizePurposeArchive(archive);
  assert.equal(result.repeated_owner_bytes, 6);
  assert.equal(result.uncovered_bytes, 1);
  assert.deepEqual(result.unchecked, ["undo"]);
  assert.deepEqual(result.open_questions, archive.purpose_trace_coverage);
  inspection.owner_bytes = { lead: 3, "challenge:lead": 3, "support:0": 3, "support:1": 3 };
  const legacy = summarizePurposeArchive(archive);
  assert.equal(legacy.repeated_owner_bytes, null);
  assert.match(legacy.accounting_warning, /duplicate challenger/);
  assert.deepEqual(legacy.owner_bytes, inspection.owner_bytes);
  inspection.covered_bytes = 0;
  assert.throws(() => summarizePurposeArchive(archive), /Inconsistent inspection/);
});

test("legacy synthesis overlap requires distinguishable reviewers", () => {
  const receipt = { answer: { inspected: [{ path: "a", start_line: 1, end_line: 1 }] } };
  const archive = {
    snapshot: "frozen", purpose_trace_coverage: [],
    inspection: { owner_bytes: { lead: 3 } },
    final_inspection: { total_bytes: 3, covered_bytes: 3, owner_bytes: { lead: 3, "synthesis-checks": 3 } },
    synthesis: { receipts: [receipt] },
  };
  assert.equal(summarizePurposeArchive(archive).repeated_owner_bytes, 3);
  archive.synthesis.receipts.push(receipt);
  assert.equal(summarizePurposeArchive(archive).repeated_owner_bytes, null);
  assert.match(summarizePurposeArchive(archive).accounting_warning, /combine independent/);
  archive.synthesis.receipts.pop();
  archive.inspection.owner_bytes = archive.final_inspection.owner_bytes;
  assert.equal(summarizePurposeArchive(archive).repeated_owner_bytes, null);
  archive.synthesis.receipts.pop();
  assert.equal(summarizePurposeArchive(archive).repeated_owner_bytes, 3);
});
