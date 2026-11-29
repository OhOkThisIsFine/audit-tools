import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildSampleAuditBundle, SAMPLE_REPORT_FINDING } from "../dist/audit/cli/sampleRunCommand.js";
import {
  buildStructuredAuditSourceManifest, intakePaths, INTAKE_SUMMARY_SCHEMA_VERSION,
} from "../dist/remediate/intake.js";
import { verifyPersistedRuntimePlan } from "../dist/remediate/contractPipeline/runtimePlanAuthority.js";
import { decideNextStep } from "../dist/remediate/steps/nextStep.js";
import { SESSION_INTENT_RELATIVE_PATH } from "../dist/shared/sessionConfig.js";
import { QuestionAuditFindingsReportSchema } from "../dist/shared/types/questionReviewReport.js";

test("unattended review preserves a grounded benign proposal without authorizing an edit", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "audit-autonomous-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, value) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value));
  };
  const json = async path => JSON.parse(await readFile(path, "utf8"));
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const paths = intakePaths(artifactsDir);
  const input = join(root, "findings.json");
  const source = join(root, "src", "queue.ts");
  const bytes = "\n".repeat(15) + "export const count = 1;\n";
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, bytes);
  const { auditFindings } = buildSampleAuditBundle([{
    ...SAMPLE_REPORT_FINDING, severity: "low", claim: "Add a test for the queue summary",
  }]);
  const [finding] = auditFindings.findings;
  assert.ok(finding, "the benign proposal must be actionable in the source report");
  await put(input, auditFindings);
  await put(join(root, SESSION_INTENT_RELATIVE_PATH), { review_mode: "autonomous" });
  await put(paths.sourceManifest, buildStructuredAuditSourceManifest(input, "input"));
  await put(paths.summary, {
    schema_version: INTAKE_SUMMARY_SCHEMA_VERSION, ready: true, source_type: "structured_audit",
    goals: ["Review the queue summary"], non_goals: [], constraints: [], affected_files: [],
    open_questions: [], source_summary: "Synthetic queue review.", acceptance_criteria: [],
    scope_summary: "Queue fixture only.", intent_summary: "Review the proposal.", filters: {},
  });
  await put(paths.intentCheckpoint, {
    schema_version: "intent-checkpoint/v1", confirmed_by: "host", confirmed_at: "2026-01-01T00:00:00Z",
    scope_summary: "Queue fixture only.", intent_summary: "Review the proposal.",
  });
  const decision = join(artifactsDir, "review_decision.json");
  // A v1 prose-derived record is not explicit approval.
  await put(decision, {
    schema_version: "remediate-code-review-decision/v1", plan_id: "old-autonomous-run",
    approved_ids: [finding.id], declined: [], created_at: "2026-01-01T00:00:00Z",
  });
  await put(join(artifactsDir, "review_resolution.json"), {});
  const first = await decideNextStep({ root, artifactsDir });
  assert.equal(first.step_kind, "collect_review_approval");
  assert.match(await readFile(first.prompt_path, "utf8"), /did not answer an issued request/);
  const request = await json(first.artifact_paths.review_request);
  const leftovers = QuestionAuditFindingsReportSchema.parse(
    await json(join(root, ".audit-tools", "autonomous-leftovers-findings.json")),
  );
  assert.deepEqual(leftovers.findings.map(f => f.id), [finding.id]);
  assert.equal((await json(decision)).plan_id, "old-autonomous-run");

  const retry = await decideNextStep({ root, artifactsDir });
  assert.equal(retry.step_kind, "collect_review_approval");
  assert.equal((await json(retry.artifact_paths.review_request)).plan_id, request.plan_id);

  assert.match(await readFile(retry.prompt_path, "utf8"), /"plan_id":/);
  await put(retry.artifact_paths.review_resolution, { declined_findings: [] });
  const unbound = await decideNextStep({ root, artifactsDir });
  assert.equal(unbound.step_kind, "collect_review_approval");
  assert.match(await readFile(unbound.prompt_path, "utf8"), /explicitly answered/);
  assert.equal((await json(decision)).plan_id, "old-autonomous-run");

  const changed = buildSampleAuditBundle([{
    ...SAMPLE_REPORT_FINDING, severity: "low", claim: "Add a test for the queue summary",
    consequence: "The revised proposal covers the summary of ready and pending entries.",
  }]).auditFindings;
  assert.equal(changed.findings[0].id, finding.id);
  await put(input, changed);
  await put(retry.artifact_paths.review_resolution, { plan_id: request.plan_id, declined_findings: [] });
  const changedReview = await decideNextStep({ root, artifactsDir });
  assert.equal(changedReview.step_kind, "collect_review_approval");
  assert.match(await readFile(changedReview.prompt_path, "utf8"), /review input changed/);
  const changedRequest = await json(changedReview.artifact_paths.review_request);
  assert.notEqual(changedRequest.plan_id, request.plan_id);
  assert.equal((await json(decision)).plan_id, "old-autonomous-run");

  await put(changedReview.artifact_paths.review_resolution, { plan_id: changedRequest.plan_id, declined_findings: [] });
  const after = await decideNextStep({ root, artifactsDir });
  assert.notEqual(after.step_kind, "collect_review_approval");
  assert.equal(after.step_kind, "contract_pipeline", "approval enters planning, not implementation");
  const explicit = await json(decision);
  assert.deepEqual(explicit.approved_ids, [finding.id]);
  const legacyBackup = (await readdir(artifactsDir)).find(name => name.startsWith("review_decision.json.consumed-"));
  assert.ok(legacyBackup, "reapproval preserves the superseded decision");
  assert.equal((await json(join(artifactsDir, legacyBackup))).plan_id, "old-autonomous-run");

  // A pre-upgrade run with a seeded plan source must not proceed on a
  // prose-derived approval. The recorded manual choice from that version
  // still works when its matching request and resolution are retained.
  const legacy = { ...explicit, schema_version: "remediate-code-review-decision/v1" };
  delete legacy.source_sha256;
  await put(decision, { ...legacy, plan_id: "old-autonomous-run" });
  const blocked = await decideNextStep({ root, artifactsDir });
  assert.equal(blocked.status, "blocked");
  assert.match(await readFile(blocked.prompt_path, "utf8"), /Start a separate remediation run/);
  await assert.rejects(verifyPersistedRuntimePlan(artifactsDir, { status: "implementing" }),
    /Start a separate remediation run/);

  const archivedResponse = (await readdir(artifactsDir)).find(name => name.startsWith("review_resolution.json.consumed-"));
  assert.ok(archivedResponse);
  // Match the V1 prompt's actual format: no plan_id was required or shown.
  await put(join(artifactsDir, archivedResponse), { declined_findings: [] });
  await put(decision, legacy);
  const resumed = await decideNextStep({ root, artifactsDir });
  assert.equal(resumed.step_kind, after.step_kind);
  assert.doesNotMatch(await readFile(resumed.prompt_path, "utf8"), /Start a separate remediation run/);
  await put(join(artifactsDir, "review_resolution.json.consumed-1"), { declined_tiers: [] });
  const ambiguous = await decideNextStep({ root, artifactsDir });
  assert.equal(ambiguous.status, "blocked");
  assert.match(await readFile(ambiguous.prompt_path, "utf8"), /Start a separate remediation run/);
  assert.equal(await readFile(source, "utf8"), bytes);
});
