import assert from "node:assert/strict";
import test from "node:test";
import { measurePurposeCoverage } from "../dist/audit/orchestrator/purposeCoverage.js";
import { inspectPurposePlan, PurposePlanSchema, purposeLensPolicy, PurposeCustomQuestionResultsSchema,
  validatePurposeCustomQuestionResults } from "../dist/audit/orchestrator/purposePlanning.js";
import { makePurposeReportBinding } from "../dist/audit/orchestrator/purposeReport.js";
import { IntentCheckpointSchema, resolveRunBoundDesignReview } from "../dist/shared/types/intentCheckpoint.js";

const span = (path, start_line, end_line = start_line) => ({ path, start_line, end_line });
const claim = (owner, ...regions) => ({ owner, regions });

test("measures UTF-8 source union and keeps unnamed, unmapped code in scope", () => {
  const result = measurePurposeCoverage(
    { "z.ts": "wiring\n", "a.ts": "é\r\n😀\r\nlast", "empty.ts": "" },
    [claim("reviewer", span("a.ts", 1, 2), span("a.ts", 2, 3))],
  );
  assert.deepEqual(result, {
    total_lines: 4, covered_lines: 3,
    total_bytes: 19, covered_bytes: 12,
    uncovered: [span("z.ts", 1)], multiply_owned: [], owner_bytes: { reviewer: 12 },
  });
});

test("reports duplicate ownership by region without counting repeated claims twice", () => {
  const result = measurePurposeCoverage({ "app.ts": "a\nb\nc\nd\ne\n" }, [
    claim("z", span("app.ts", 1, 4)),
    claim("a", span("app.ts", 2, 4), span("app.ts", 3)),
    claim("z", span("app.ts", 2, 3)),
  ]);
  assert.deepEqual(result.multiply_owned, [{ ...span("app.ts", 2, 4), owners: ["a", "z"] }]);
  assert.deepEqual(result.owner_bytes, { a: 6, z: 8 });
  assert.deepEqual(result.uncovered, [span("app.ts", 5)]);
  assert.equal(result.covered_bytes, 8);
});

test("does not accept unknown or impossible source references", () => {
  const sources = { "a.ts": "x\n", "empty.ts": "" };
  assert.throws(() => measurePurposeCoverage(sources, [claim("x", span("toString", 1))]), /unknown source/);
  for (const region of [span("a.ts", 0), span("a.ts", 1, 2),
    span("a.ts", 1, 0), span("a.ts", 0.5, 1), span("empty.ts", 1)]) {
    assert.throws(() => measurePurposeCoverage(sources, [claim("x", region)]), /Invalid purpose coverage range/);
  }
  assert.throws(() => measurePurposeCoverage(sources, [claim("")]), /nonempty owner/);
});

test("counts blank lines without adding a phantom line after a final newline", () => {
  const result = measurePurposeCoverage({ "a.ts": "\n\n" }, [
    claim("constructor", span("a.ts", 2)), claim("__proto__", span("a.ts", 1)),
  ]);
  assert.deepEqual(result.uncovered, []);
  assert.equal(result.covered_lines, 2);
  assert.equal(result.covered_bytes, 2);
  assert.equal(Object.hasOwn(result.owner_bytes, "__proto__"), true);
  assert.equal(result.owner_bytes.__proto__, 1);
});

test("purpose planning preserves confirmed lens identities and every custom source obligation", () => {
  const sources = { "app.ts": "a\nb\nc\n" };
  const map = { nodes: [] };
  const definitions = [{ lens: "custom:token-efficiency", questions: [{
    key: "loader-size", title: "Loader size", expectation: "Explain what enters the first prompt.",
    source_refs: [span("app.ts", 2, 3)], parts: [{ part_id: "cold-start", expectation: "Trace a cold start." }],
  }] }];
  const intent = IntentCheckpointSchema.parse({
    schema_version: "intent-checkpoint/v1", confirmed_at: "2026-11-30T00:00:00Z", confirmed_by: "host",
    scope_summary: "All code", intent_summary: "Review cost and correctness", lens_selection: {
      include: ["behavior", "custom:token-efficiency"], exclude: ["security"],
      custom: { answered_at: "2026-11-30T00:00:00Z", definitions },
    },
  });
  const policy = purposeLensPolicy(intent, sources);
  assert.deepEqual(policy.custom, definitions);
  assert.throws(() => purposeLensPolicy({ ...intent, confirmed_at: "2026-12-01T00:00:00Z" }, sources), /Reconfirm.*custom:token-efficiency/);
  assert.throws(() => purposeLensPolicy(intent, { "app.ts": "a\nb\n" }), /invalid source range/);
  const lens = (id, primary_regions = [], inspect_regions = []) => ({
    id, nodes: [], primary_regions, inspect_regions, purpose: "Review", distinct_contribution: "Review", prompt: "Review",
  });
  const incomplete = { lenses: [lens("custom:token-efficiency", [span("app.ts", 1, 2)]), lens("security", [span("app.ts", 3)])] };
  assert.deepEqual(inspectPurposePlan(incomplete, map, sources, policy).lens_selection_issues, [
    "Include the confirmed lens behavior.",
    "Remove security (not in the confirmed exact list).",
    "Remove the explicitly excluded lens security.",
    "custom:token-efficiency question loader-size requires assigned inspection of app.ts:2-3.",
  ]);
  const approved = PurposePlanSchema.parse({ lenses: [
    lens("behavior", [span("app.ts", 1, 3)]),
    lens("custom:token-efficiency", [], [span("app.ts", 2), span("app.ts", 3)]),
  ] });
  assert.deepEqual(inspectPurposePlan(approved, map, sources, policy).lens_selection_issues, []);
  assert.equal(makePurposeReportBinding({ snapshotId: "s", lens: approved.lenses[1], sources }).question.lens, "custom:token-efficiency");
  const aliased = { lenses: [...approved.lenses, lens("token-efficiency")] };
  assert.throws(() => inspectPurposePlan(aliased, map, sources, policy), /Duplicate canonical lens ID/);
  assert.deepEqual(inspectPurposePlan({ lenses: [lens("maintainability")] }, map, sources).lens_selection_issues, []);
});

test("purpose challenge mode is a run-bound choice independent of conceptual depth", () => {
  const confirmed_at = "2026-11-30T00:00:00Z";
  for (const purpose_challenge_mode of ["full", "selective", "none"]) {
    const checkpoint = IntentCheckpointSchema.parse({
      schema_version: "intent-checkpoint/v1", confirmed_at, confirmed_by: "host",
      scope_summary: "All code", intent_summary: "Review", design_review: {
        conceptual_depth: "deep", answered_at: confirmed_at, purpose_challenge_mode,
      },
    });
    assert.equal(resolveRunBoundDesignReview(checkpoint)?.purpose_challenge_mode, purpose_challenge_mode);
    assert.equal(resolveRunBoundDesignReview({ ...checkpoint, confirmed_at: "2026-12-01T00:00:00Z" }), undefined);
  }
});

test("custom lead results account for every exact part without inventing inspection", () => {
  const sources = { "app.ts": "a\nb\nc\n" };
  const definitions = [{ lens: "custom:token-efficiency", questions: [{
    key: "loader-size", title: "Loader size", expectation: "Explain prompt size.",
    source_refs: [span("app.ts", 2, 3)], parts: [
      { part_id: "cold-start", expectation: "Trace a cold start." },
      { part_id: "warm-start", expectation: "Trace a warm start." },
    ],
  }] }];
  const accepted = { question_key: "loader-size", part_id: "cold-start", status: "answered",
    outcome: "The cold-start branch attaches the schema.", source_refs: [span("app.ts", 2)] };
  const unresolved = { question_key: "loader-size", part_id: "warm-start", status: "unresolved",
    outcome: "The warm-start policy comes from a runtime setting absent from the snapshot.", source_refs: [] };
  const inspected = [span("app.ts", 1, 2)];
  const check = (results) => validatePurposeCustomQuestionResults(definitions,
    PurposeCustomQuestionResultsSchema.parse(results), inspected, sources);
  assert.doesNotThrow(() => check([accepted, unresolved]));
  assert.throws(() => check([accepted]), /Missing.*warm-start/);
  assert.throws(() => check([accepted, accepted, unresolved]), /Unknown or duplicate/);
  assert.throws(() => check([{ ...accepted, part_id: "unexpected" }, unresolved]), /Unknown or duplicate/);
  assert.throws(() => check([{ ...accepted, part_id: "cold-start " }, unresolved]));
  assert.throws(() => check([{ ...accepted, source_refs: [] }, unresolved]), /issued source anchor/);
  assert.throws(() => check([{ ...accepted, source_refs: [span("app.ts", 1)] }, unresolved]), /issued source anchor/);
  assert.throws(() => check([{ ...accepted, source_refs: [span("app.ts", 3)] }, unresolved]), /exactly inspected source/);
  assert.throws(() => check([accepted, { ...unresolved, source_refs: [span("app.ts", 3)] }]), /exactly inspected source/);
  assert.throws(() => check([accepted, { ...unresolved, outcome: " " }]));
});
