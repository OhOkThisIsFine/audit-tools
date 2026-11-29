import assert from "node:assert/strict";
import test from "node:test";
import { buildQuestionAuditFindingsReport } from "../dist/audit/reporting/questionReport.js";
import { renderSynthesisNarrativePrompt } from "../dist/audit/reporting/synthesisNarrativePrompt.js";

const schema_version = "audit-tools/question-review/v1";
const identity = { schema_version, snapshot_id: "fixture", question_id: "option", revision_id: "first" };
const source = { path: "src/fixture.ts", start_line: 1, end_line: 1 };
const dependency = { kind: "source", key: source.path, fingerprint: "fixture-source" };
const reportPath = "C:/repo/artifacts/audit-findings.json";
const designOption = {
  schema_version, question_id: identity.question_id, revision_id: identity.revision_id,
  finding_id: "design", kind: "design_opportunity", severity: "low", confidence: "medium",
  claim: "Share index reads.", consequence: "Less I/O in exchange for retaining the index longer.",
  next_step: "Compare cold and warm reads.", evidence_ids: [], observation_ids: ["observed"],
  source_refs: [source], verification: [],
};

function fixture({ overflow = false } = {}) {
  const question = {
    ...identity, lens: "architecture", inventory_item_ids: ["fixture"], expected_outcome: "Check index reuse.",
    requested_parts: [{ part_id: "check", expectation: "Check how the index is read." }],
    source_dependencies: [dependency], evidence_dependencies: [], plan_status: "pending",
  };
  const submission = {
    ...identity, assignment_id: "assignment", submission_id: "accepted",
    inspected_sources: [source], evidence_ids: [], limitations: ["No runtime tests were executed."],
    answer: {
      outcome: "findings",
      observations: [{ ...identity, observation_id: "observed", part_id: "check", kind: "source_confirmed",
        statement: "The index has two readers.", source_refs: [source], evidence_refs: [] }],
      parts: [{ part_id: "check", outcome: "findings", observation_ids: ["observed"] }],
      findings: [designOption,
        { ...designOption, finding_id: "unsupported", claim: "Unsupported change.", observation_ids: ["missing"] }],
    },
  };
  return buildQuestionAuditFindingsReport({
    plan: {
      schema_version, snapshot_id: identity.snapshot_id, inventory: [],
      questions: [question, { ...question, question_id: "deferred", plan_status: "deferred", plan_reason: "Fixtures unavailable." }],
      omissions: [{ surface_id: "legacy", reason: "Outside approved scope.", source_refs: [] }], lens_decisions: [],
    },
    accepted: [{ schema_version, accepted_at: "2026-01-01T12:00:00Z", submission, dependency_bindings: [dependency] }],
    evidence: [], dependenciesByQuestion: new Map([[identity.question_id, [dependency]]]),
    auditRead: null, fileCoverage: { admitted_count: 2, inspected_count: 1, gaps: ["src/unvisited.ts"] },
    analyzerCoverageGaps: overflow
      ? Array.from({ length: 7 }, (_, i) => `Unavailable analyzer ${i + 1}.`)
      : ["No offline advisory data."],
  });
}

test("narrative brief has supported tradeoffs and material coverage limits without a mandatory report read", () => {
  const report = fixture();
  const prompt = renderSynthesisNarrativePrompt(report, reportPath);
  assert.ok(report.question_review.findings.some(row => row.sources[0].finding_id === "unsupported"),
    "retained history is not automatically a supported design option");
  for (const detail of ["Question coverage: incomplete", "1/2 admitted files", "src/unvisited.ts",
    "legacy: Outside approved scope.", "No offline advisory data.", "Fixtures unavailable.",
    "No runtime tests were executed.", "Supported design options (not confirmed defects)",
    designOption.claim, designOption.consequence, designOption.next_step]) {
    assert.ok(prompt.includes(detail), detail);
  }
  assert.doesNotMatch(prompt, /Unsupported change\.|before summarizing the result/);
  assert.ok(prompt.includes(`Open ${reportPath} only if`));
  for (const requirement of ["same evidenced invariant failure, not by similar symptoms",
    "producer through persistence and validation to the consuming outcome",
    "end-to-end regression check", "boundary that remains untested"]) {
    assert.ok(prompt.includes(requirement), requirement);
  }
});

test("narrative brief prioritizes severe findings and points to the full report for material overflow", () => {
  const report = fixture({ overflow: true });
  const findings = Array.from({ length: 121 }, (_, index) => ({
    id: `fixture-${index}`, severity: index === 120 ? "critical" : "low", category: "confirmed_defect",
    lens: "behavior", title: "Fixture finding", summary: "Fixture summary.", affected_files: [],
  }));
  const prompt = renderSynthesisNarrativePrompt({ ...report, findings }, reportPath);
  assert.ok(prompt.includes("fixture-120 [critical"));
  assert.ok(!prompt.includes("fixture-119 [low"));
  assert.match(prompt, /1 more findings, every one at `low` severity or below/);
  assert.match(prompt, /Analyzer coverage gaps \(separate from reviewer coverage\) \(7\):[\s\S]+1 more; see full report if relevant/);
  assert.ok(!prompt.includes("Unavailable analyzer 7."));
  assert.ok(prompt.includes(reportPath));
});
