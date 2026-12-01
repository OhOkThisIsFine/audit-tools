import assert from "node:assert/strict";
import test from "node:test";
import { acceptPurposeSupport, verifyPurposeSupport } from "../dist/audit/orchestrator/purposeFollowup.js";
import { buildPurposeReport, makePurposeReportBinding } from "../dist/audit/orchestrator/purposeReport.js";
import { QuestionAuditFindingsReportSchema } from "../dist/shared/types/questionReviewReport.js";

const sources = { "ledger.js": "credit(paid);\nupdate(total);\nwrite(done);\n" };
const first = { path: "ledger.js", start_line: 1, end_line: 1 };
const second = { ...first, start_line: 2, end_line: 2 };
const outside = { ...first, start_line: 3, end_line: 3 };
const lens = { id: "behavior", purpose: "Preserve balances", distinct_contribution: "Trace posting outcomes",
  nodes: [], primary_regions: [first, second], inspect_regions: [], prompt: "Check both posting outcomes." };
const lead = makePurposeReportBinding({ snapshotId: "snapshot", lens, sources });
const binding = makePurposeReportBinding({ snapshotId: "snapshot", lens, sources, followupKey: "two-gaps" });
const acceptedAt = "2026-11-30T10:00:00Z";
const { schema_version, question_id, revision_id, snapshot_id, assignment_id } = binding.assignment;
const identity = { schema_version, question_id, revision_id, snapshot_id };
const observations = [first, second].map((ref, i) => ({
  ...identity, observation_id: "observation-" + i, part_id: "assessment", kind: "source_confirmed",
  statement: "Observed posting effects in ledger", source_refs: [ref], evidence_refs: [],
}));
const findings = [first, second].map((ref, i) => ({
  schema_version, question_id, revision_id, finding_id: "claim-" + i, kind: "confirmed_defect",
  severity: "medium", confidence: "high", claim: "The posting adds a duplicate balance", consequence: "Ledger overstates balance",
  next_step: "Check existing postings", evidence_ids: [], observation_ids: [observations[i].observation_id],
  source_refs: [ref], verification: [],
}));
const submission = { ...identity, assignment_id, submission_id: "gap-review", inspected_sources: [first, second],
  evidence_ids: [], limitations: [], answer: { outcome: "findings", observations, findings,
    parts: [{ part_id: "assessment", outcome: "findings", observation_ids: observations.map(item => item.observation_id) }] } };
const followup = { narrative: "Two candidates", inspected: [first, second], unresolved: [], submission };
const confirmed = { claim_id: "claim-0", disposition: "confirmed", reason: "Traced posting", source_refs: [first] };
const unresolved = { claim_id: "claim-1", disposition: "unresolved", reason: "Cannot prove upstream input", source_refs: [] };
const verification = { inspected: [first], decisions: [confirmed, unresolved] };

test("support accepts only exact binding and cites inspected assigned code", () => {
  assert.equal(acceptPurposeSupport(binding, { ...followup, submission: undefined }, sources, acceptedAt), undefined);
  assert.deepEqual(acceptPurposeSupport(binding, followup, sources, acceptedAt), submission);
  assert.throws(() => acceptPurposeSupport(lead, followup, sources, acceptedAt), /current issued assignment/);
  assert.throws(() => acceptPurposeSupport(binding, { ...followup, inspected: [first] }, sources, acceptedAt), /inspection/);
  const oversized = { ...findings[0], source_refs: [{ ...first, end_line: 3 }] };
  assert.throws(() => acceptPurposeSupport(binding, { ...followup, inspected: [first, second, outside],
    submission: { ...submission, answer: { ...submission.answer, findings: [oversized] } },
  }, sources, acceptedAt), /anchored to the requested regions/);
});

test("independent verification is exhaustive, exact, and source-bound", () => {
  assert.throws(() => verifyPurposeSupport(submission, { ...verification, decisions: [confirmed] }, sources), /Missing.*claim-1/);
  assert.throws(() => verifyPurposeSupport(submission, { ...verification,
    decisions: [{ ...confirmed, claim_id: " claim-0" }, unresolved] }, sources), /Unknown/);
  assert.throws(() => verifyPurposeSupport(submission, { ...verification,
    inspected: [first, outside], decisions: [{ ...confirmed, source_refs: [outside] }, unresolved] }, sources), /original citation/);
  assert.throws(() => verifyPurposeSupport(submission, { ...verification,
    inspected: [second] }, sources), /independently inspected source/);
});

test("refuting a claim can cite a narrower decisive branch, not an unrelated empty result", () => {
  const broadFinding = { ...findings[0], source_refs: [{ ...first, end_line: 2 }] };
  const broad = { ...submission, answer: { ...submission.answer, findings: [broadFinding, findings[1]] } };
  const rejected = { ...confirmed, disposition: "rejected", reason: "The first branch exits before the duplicate write." };
  assert.equal(verifyPurposeSupport(broad, { inspected: [first], decisions: [rejected, unresolved] }, sources)[0].disposition, "rejected");
  assert.throws(() => verifyPurposeSupport(broad, { inspected: [first], decisions: [{ ...rejected, source_refs: [] }, unresolved] }, sources), /decisive refuting code/);
});

test("one unresolved candidate does not suppress a verified sibling or lose source provenance", () => {
  const findingHolds = verifyPurposeSupport(submission, verification, sources);
  const inputs = { bindings: [lead, binding], submissions: [submission], auditRead: null,
    coverageGapPaths: [], otherInspectionRegions: [outside], acceptedAt };
  const report = buildPurposeReport({ ...inputs, findingHolds });
  assert.deepEqual(report.question_review.finding_holds, findingHolds);
  assert.deepEqual(report.question_review.accepted[0].submission, submission);
  assert.equal(report.findings.length, 1);
  assert.deepEqual(report.findings[0].question_review_sources, [findings[0]]);
  assert.equal(report.findings[0].lens, "behavior");
  assert.equal(report.question_review.lens_decisions.length, 1);
  const forged = buildPurposeReport(inputs);
  forged.question_review.finding_holds = findingHolds.map(hold => ({ ...hold, disposition: "rejected" }));
  assert.equal(QuestionAuditFindingsReportSchema.safeParse(forged).success, false);
});
