import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

async function source(t) {
  const { register } = await import("tsx/esm/api");
  const unregister = register({ tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)) });
  t.after(unregister);
  const [{ executionPlanIssues }, { StateStore }, { runTriagePhase }, { submitRemediationGateResult }] =
    await Promise.all([
      import("../src/remediate/contractPipeline/executionPlan.ts"),
      import("../src/remediate/state/store.ts"),
      import("../src/remediate/phases/triage.ts"),
      import("../src/remediate/steps/submitGateResult.ts"),
    ]);
  return { executionPlanIssues, StateStore, runTriagePhase, submitRemediationGateResult };
}

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "atb-state-admission-"));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), resolve(parent));
    assert.equal(target, root);
    await rm(target, { recursive: true, force: true });
  });
  return root;
}

const finding = {
  id: "fixture-finding", title: "Fixture finding", category: "fixture",
  severity: "low", confidence: "high", lens: "fixture", summary: "Synthetic only", affected_files: [],
};
const assertion = { kind: "positive", description: "Works", scope_paths: ["blank.txt"] };
const requirement = {
  id: "req", description: "Fixture requirement", change_kind: "structural",
  source_finding_ids: [finding.id], assertions: [assertion],
};
const unit = {
  id: "unit-a", title: "Fixture unit", description: "Fixture unit",
  source_finding_ids: [finding.id], requirement_ids: [requirement.id], dependencies: [],
  read_paths: ["blank.txt"], allowed_files: ["blank.txt"], required_tests: [],
  affected_interfaces: [], addresses_counterexample_ids: [],
};
const secondUnit = { ...unit, id: "unit-b" };
const plan = {
  plan_id: "fixture-plan", objective: "Synthetic fixture", non_goals: [],
  requirements: [requirement], units: [unit, secondUnit], source_dispositions: [],
};
const bound = {
  ...plan, findings: [finding], review_revision_sha256: "1".repeat(64),
  project_type: "fixture", candidate_closing_actions: ["none"],
};
const items = Object.fromEntries(plan.units.map(({ id }) => [id, { unit_id: id, status: "blocked" }]));

test("authoring reports shared reference failures once and preserves authoring-only checks", async t => {
  const { executionPlanIssues, StateStore } = await source(t);
  const root = await fixture(t);
  const authoringSource = { plan_id: plan.plan_id, findings: [finding] };
  const validate = (candidate, source = authoringSource) => executionPlanIssues(root, source, candidate);
  assert.deepEqual(validate(plan), []);
  assert.equal(validate({ ...plan, units: [] }).filter(issue => issue === "Requirement req has no execution unit.").length, 1);
  const dropped = { ...unit, source_finding_ids: [] };
  const droppedPlan = { ...plan, units: [dropped, secondUnit] };
  assert.equal(validate(droppedPlan).filter(issue => issue === "Unit unit-a drops requirement source finding fixture-finding.").length, 1);
  await assert.rejects(new StateStore(root).saveState({ status: "implementing", plan: { ...bound, ...droppedPlan }, items }), /drops requirement source finding/);
  assert.ok(validate(plan, { ...authoringSource, findings: [finding, { ...finding, id: "unassigned" }] })
    .includes("Source finding unassigned has no execution or explicit disposition."));
  assert.ok(validate({ ...plan, units: [{ ...unit, dependencies: [secondUnit.id] }, { ...secondUnit, phase_ordinal: 1 }] })
    .includes("Unit unit-a depends on a later integration phase."));
  assert.ok(validate({ ...plan, units: [{ ...unit, allowed_files: ["../outside.txt"] }, secondUnit] })
    .some(issue => issue.includes("escapes the repository")));
  const assertionPlan = { ...plan, requirements: [{
    ...requirement, assertions: [{ ...assertion, source_obligation: { finding_id: "unbound", obligation_id: "other" } }],
  }] };
  assert.ok(validate(assertionPlan).some(issue => issue.includes("unknown or changed source assertion")));
});

test("StateStore checks worker waiting and nested closing payloads on read and write", async t => {
  const { StateStore } = await source(t);
  const root = await fixture(t);
  const store = new StateStore(root);
  const statePath = join(root, "state.json");
  const waiting = { status: "waiting_for_clarification", plan: bound, items: {
    ...items, [unit.id]: { unit_id: unit.id, status: "needs_clarification",
      clarification_question: { category: "scope_of_fix", description: "Synthetic question?" } },
  } };
  const closingPlan = { action: "none", closing_action_preview: { action: "none", files: [], commit_message: "Fixture" } };
  const closing = { status: "closing", plan: bound, items, closing_plan: closingPlan };
  for (const state of [{ status: "planning" }, waiting, closing, { status: "complete" }]) {
    await store.saveState(state);
    const { contract_version, ...loaded } = await store.loadState();
    assert.equal(contract_version, "remediate-code-state/v2");
    assert.deepEqual(loaded, state);
  }
  const validBytes = await readFile(statePath);
  for (const [invalid, diagnostic] of [
    [{ status: waiting.status }, /requires a persisted plan.*requires persisted items/],
    [{ ...waiting, items: undefined }, /requires persisted items/],
    [{ ...waiting, plan: undefined }, /requires a persisted plan/],
    [{ ...closing, closing_plan: { ...closingPlan, action: "unsupported" } }, /closing_plan\.action/],
    [{ ...closing, closing_plan: { ...closingPlan, closing_action_preview: { ...closingPlan.closing_action_preview, files: "invalid" } } }, /closing_plan\.closing_action_preview\.files/],
  ]) {
    await assert.rejects(store.saveState(invalid), diagnostic);
    assert.deepEqual(await readFile(statePath), validBytes);
    const invalidBytes = JSON.stringify(invalid);
    await writeFile(statePath, invalidBytes);
    await assert.rejects(store.loadState(), diagnostic);
    assert.equal(await readFile(statePath, "utf8"), invalidBytes);
    await writeFile(statePath, validBytes);
  }
});

test("triage rejects repeated and conflicting unit IDs before submit or direct-file effects", async t => {
  const { StateStore, runTriagePhase, submitRemediationGateResult } = await source(t);
  const root = await fixture(t);
  const artifactsDir = root;
  const state = { status: "waiting_for_triage", plan: bound, items };
  const store = new StateStore(artifactsDir);
  const decisionPath = join(artifactsDir, "triage_resolution.json");
  await store.saveState(state);
  const baseline = await readFile(join(artifactsDir, "state.json"));

  const decide = (unit_id, action) => ({ unit_id, action });
  const submit = source => submitRemediationGateResult({ lane: "triage", artifactsDir, source });
  const valid = JSON.stringify({ plan_id: plan.plan_id, items: [decide(unit.id, "retry"), decide(secondUnit.id, "ignore")] });
  assert.equal((await submit(valid)).written, true);
  const validBytes = await readFile(decisionPath);
  for (const [decisions, diagnostic] of [
    [[decide(unit.id, "retry"), decide(unit.id, "ignore")], /Duplicate unit_id/],
    [[decide(unit.id, "ignore"), decide(unit.id, "ignore")], /Duplicate unit_id/],
    [[decide(unit.id, "ignore"), decide(secondUnit.id, "retry"), decide(unit.id, "halt")], /Duplicate unit_id/],
    [[decide("missing", "ignore")], /Unknown unit_id/],
    [[decide(unit.id, "unsupported")], /Expected one of retry, ignore, halt/],
  ]) {
    const invalid = JSON.stringify({ plan_id: plan.plan_id, items: decisions });
    const admission = await submit(invalid);
    assert.equal(admission.written, false);
    assert.match(admission.issues.map(issue => issue.message).join("\n"), diagnostic);
    assert.deepEqual(await readFile(decisionPath), validBytes);
    await writeFile(decisionPath, invalid);
    const before = structuredClone(state);
    await assert.rejects(runTriagePhase(state, { root, artifactsDir }), diagnostic);
    assert.deepEqual(state, before);
    assert.deepEqual(await readFile(join(artifactsDir, "state.json")), baseline);
    assert.equal(await readFile(decisionPath, "utf8"), invalid);
    await writeFile(decisionPath, validBytes);
  }
  const result = await runTriagePhase(structuredClone(state), { root, artifactsDir });
  assert.equal(result.status, "implementing");
  assert.equal(result.items[unit.id].status, "pending");
  assert.equal(result.items[secondUnit.id].status, "ignored");
});
