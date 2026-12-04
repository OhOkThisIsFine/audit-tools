import assert from "node:assert/strict";
import test from "node:test";
import { makePurposeReportBinding, acceptPurposeSubmission, buildPurposeReport, purposeSubmissionJsonSchema } from "../dist/audit/orchestrator/purposeReport.js";

const region = { path: "src/ledger.js", start_line: 1, end_line: 2 };
const binding = makePurposeReportBinding({
  snapshotId: "snapshot-a",
  lens: { id: "replay_safety", purpose: "Balances are stable when crossed events replay.",
    distinct_contribution: "Independent tests of data regeneration semantics.", nodes: [],
    primary_regions: [region], inspect_regions: [], prompt: "Trace duplicate event delivery into the ledger." },
  sources: { "src/ledger.js": "function apply(e) { return e.amount; }\nexport { apply };\n" },
});
const acceptedAt = "2026-11-30T10:00:00Z";
const { schema_version, question_id, revision_id, snapshot_id } = binding.question;
const anchor = { path: region.path, start_line: 1, end_line: 1 };
const observation = { schema_version, question_id, revision_id, snapshot_id, observation_id: "processing",
  part_id: "assessment", kind: "source_confirmed", statement: "apply returns an amount without checking prior posting",
  source_refs: [anchor], evidence_refs: [] };
const finding = { schema_version, question_id, revision_id, finding_id: "duplicate",
  kind: "confirmed_defect", severity: "medium", confidence: "high", claim: "Replay posts duplicate amount",
  consequence: "Balances overstate amount", next_step: "Trace stable replay identity", evidence_ids: [],
  observation_ids: ["processing"], source_refs: [anchor], verification: [] };
const submission = { schema_version, question_id, revision_id, snapshot_id, assignment_id: binding.assignment.assignment_id,
  submission_id: "replay-review", inspected_sources: [region], evidence_ids: [], limitations: [],
  answer: { outcome: "findings", observations: [observation], findings: [finding],
    parts: [{ part_id: "assessment", outcome: "findings", observation_ids: ["processing"] }] } };
const input = { bindings: [binding], submissions: [submission], auditRead: null, coverageGapPaths: [], acceptedAt };

test("native actionable finding keeps exact accepted claim", () => {
  assert.equal(purposeSubmissionJsonSchema().type, "object");
  const report = buildPurposeReport(input);
  assert.equal(report.question_review.completion, "complete");
  assert.equal(report.findings.length, 1);
  assert.deepEqual(report.findings[0].question_review_sources, [finding]);
  assert.deepEqual(report.question_review.accepted[0].submission, submission);
});

test("merged severity follows the highest still-supported effect after narrowing", () => {
  const critical = {...finding, severity:"critical"};
  const other = {...finding, finding_id:"other", severity:"high", claim:"A saved list failure persists"};
  const result = buildPurposeReport({...input, submissions:[{...submission, answer:{...submission.answer, findings:[critical, other]}}],
    findingNarrowings:[{answer_id:submission.submission_id, finding_id:finding.finding_id, retained_claim:"Only the display changes",
      retained_consequence:"Display disagrees", severity:"low", reason:"The persistence assertion is refuted.",
      evidence:[{...anchor, establishes:"Only display conversion occurs."}]}],
    consolidations:[{decision_id:"group", decided_by:"review", reason:"Same mechanism", sources:
      [critical, other].map(({finding_id})=>({answer_id:submission.submission_id,finding_id}))}]});
  assert.equal(result.findings[0].severity,"high");
  assert.match(result.findings[0].summary,/Display disagrees/);
  assert.match(result.findings[0].summary,/A saved list failure persists/);
});

test("an unresolved challenge preserves the accepted answer but blocks action", () => {
  const report = buildPurposeReport({ ...input, unresolvedLensIds: ["replay_safety"] });
  assert.equal(report.question_review.completion, "incomplete");
  assert.equal(report.findings.length, 0);
  assert.equal(report.question_review.findings[0].actionable, false);
  assert.deepEqual(report.question_review.accepted[0].submission, submission);
  assert.throws(() => buildPurposeReport({ ...input, unresolvedLensIds: ["unknown"] }), /unknown lens/);
});

test("partial inspection remains partial; file-only coverage is rejected", () => {
  const report = buildPurposeReport({ ...input, submissions: [{ ...submission, inspected_sources: [anchor] }] });
  assert.equal(report.question_review.completion, "incomplete");
  assert.deepEqual(report.question_review.file_coverage.gaps, [region.path]);
  assert.throws(() => acceptPurposeSubmission(binding, { ...submission,
    inspected_sources: [{ path: region.path }] }, acceptedAt), /exact source region/);
});

test("rejects stale bindings and findings without precise sources", () => {
  assert.throws(() => acceptPurposeSubmission(binding, { ...submission, revision_id: "different" }, acceptedAt), /current issued assignment/);
  assert.throws(() => acceptPurposeSubmission(binding, { ...submission, answer: { ...submission.answer,
    findings: [{ ...finding, source_refs: [{ path: region.path }] }] } }, acceptedAt), /source-anchored/);
});

test("reported independent and follow-up inspections count without pretending to be lead claims", () => {
  const partial = { ...submission, inspected_sources: [anchor] };
  const replay = { ...input, submissions: [partial] };
  const lastLine = { ...region, start_line: 2 };
  const report = buildPurposeReport({ ...replay, otherInspectionRegions: [lastLine] });
  assert.equal(report.question_review.completion, "complete");
  assert.deepEqual(report.question_review.accepted[0].submission.inspected_sources, [anchor]);
  assert.throws(() => buildPurposeReport({ ...replay,
    otherInspectionRegions: [{ ...lastLine, end_line: 9 }] }), /invalid inspection region/);
});

test("a shared cause groups cross-lens remediation without merging exact findings", () => {
  const second = makePurposeReportBinding({
    snapshotId: "snapshot-a",
    lens: { id: "failure_recovery", purpose: "Retries keep a stable ledger.",
      distinct_contribution: "Trace replay effects after interrupted operations.", nodes: [],
      primary_regions: [region], inspect_regions: [], prompt: "Trace an interrupted delivery retry." },
    sources: { "src/ledger.js": "function apply(e) { return e.amount; }\nexport { apply };\n" },
  });
  const secondIdentity = {
    question_id: second.question.question_id, revision_id: second.question.revision_id,
  };
  const retry = {
    ...submission, ...secondIdentity, assignment_id: second.assignment.assignment_id, submission_id: "retry-review",
    answer: {
      ...submission.answer,
      observations: [{ ...observation, ...secondIdentity }],
      findings: [{ ...finding, ...secondIdentity, finding_id: "retry", claim: "Interrupted delivery retry reposts",
        consequence: "Retried work increases the balance" }],
    },
  };
  const baseline = { ...input, bindings: [binding, second], submissions: [submission, retry] };
  const sources = [{ answer_id: "replay-review", finding_id: "duplicate" }, { answer_id: "retry-review", finding_id: "retry" }];
  const withoutGroups = buildPurposeReport(baseline);
  const withGroups = buildPurposeReport({ ...baseline, sharedCauseGroups: [{ sources }] });
  assert.deepEqual(withGroups.findings, withoutGroups.findings);
  assert.equal(withoutGroups.work_blocks.length, 2);
  assert.deepEqual(withGroups.work_blocks.map(block => block.finding_ids), [withGroups.findings.map(item => item.id).sort()]);
  assert.throws(() => buildPurposeReport({ ...baseline, sharedCauseGroups: [{ sources }, { sources }] }), /overlapping shared-cause/);
  assert.throws(() => buildPurposeReport({
    ...baseline, sharedCauseGroups: [{ sources }],
    findingHolds: [{ ...sources[1], disposition: "unresolved", reason: "Retry evidence missing." }],
  }), /not actionable/);
  assert.throws(() => buildPurposeReport({
    ...baseline, sharedCauseGroups: [{ sources }],
    consolidations: [{ decision_id: "same-issue", decided_by: "synthesis", reason: "Same defect", sources }],
  }), /at least two distinct findings/);
});
