import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePurposeAuditStep } from "../dist/audit/cli/purposeAuditStep.js";
import { hashContent } from "../dist/shared/hash.js";
import { makePurposeReportBinding } from "../dist/audit/orchestrator/purposeReport.js";
import { purposeDigest } from "../dist/audit/orchestrator/purposePlanning.js";
import { synthesisCheckId } from "../dist/audit/orchestrator/purposeSynthesis.js";

const source = "export const total = (item) => item.amount;\nexport const summary = (item) => String(total(item));\n";
const first = { path: "ledger.js", start_line: 1, end_line: 1 };
const second = { path: "ledger.js", start_line: 2, end_line: 2 };
const all = { ...first, end_line: 2 };
const evidenceLimit = "Production telemetry is not part of the frozen evidence.";
const map = { goal: "Show a customer a balance", evidence_limits: [evidenceLimit], nodes: [
  { id: "input", purpose: "Receive an item", kind: "start", regions: [first] },
  { id: "output", purpose: 'Show a "balance" [end]', kind: "outcome", regions: [second] },
  { id: "support", purpose: "Standalone release support", kind: "step", regions: [], uncertainty: "No frozen caller anchored yet." },
], edges: [{ from: "input", to: "output", when: "an item exists" }],
critical_traces: [{ flow_id: "customer-balance", paths: [["input", "output"]] }] };
const lens = { id: "behavior", purpose: "Check the balance matches its source", distinct_contribution: "Traces the display handoff",
  nodes: ["input", "output"], primary_regions: [all], inspect_regions: [], prompt: "Trace the displayed amount from the input." };
const plan = { lenses: [lens] };

const laneKey = (step, role) => Object.keys(step.artifactPaths).find(key => key.startsWith("purpose_" + role + "_") && key.endsWith("_prompt"));
async function submit(step, role, result, issuedKey) {
  const key = issuedKey ?? laneKey(step, role);
  assert.ok(key, "expected " + role + " prompt");
  const text = await readFile(step.artifactPaths[key], "utf8");
  const digest = text.match(/"prompt_sha256": "([a-f0-9]{64})"/)?.[1];
  assert.ok(digest);
  await writeFile(step.artifactPaths[key.replace(/_prompt$/, "_results")], JSON.stringify({
    contract_version: "review-submission/v1", prompt_sha256: digest, review: { mode: "independent", reason: "Synthetic independent replay fixture" }, result,
  }));
  return text;
}

test("purpose phases resume independently and preserve source coverage through synthesis", async () => {
  const root = await mkdtemp(join(tmpdir(), "purpose-audit-"));
  try {
    const artifactsDir = join(root, "audit");
    await mkdir(join(artifactsDir, "purpose-review"), { recursive: true });
    await writeFile(join(artifactsDir, "purpose-review", "workflow.json"), JSON.stringify({version:1,strategy:"legacy"}));
    await writeFile(join(root, "ledger.js"), source);
    const bundle = {
      repo_manifest: { files: [{ path: "ledger.js", hash: hashContent(source) }] },
      file_disposition: { files: [{ path: "ledger.js", status: "included" }] },
      critical_flows: { flows: [{ id: "customer-balance", name: "Customer balance",
        entrypoints: ["ledger.js"], paths: ["ledger.js"], concerns: [] }] },
    };
    const next = () => preparePurposeAuditStep({ root, sourceRoot: root, artifactsDir, bundle, challengeMode: "full" });
    const mapper = await next();
    assert.equal(mapper.progress.pending_packets, 1);
    assert.equal(laneKey(await next(), "mapper"), laneKey(mapper, "mapper"));
    const mapperPrompt = await submit(mapper, "mapper", map);
    assert.match(mapperPrompt, /Do not invent graph nodes or pseudo-modules/);

    const designer = await next();
    const planWithGap = { lenses: [{ ...lens, primary_regions: [first] }] };
    await submit(designer, "lens_designer", planWithGap);
    const planChallenge = await next();
    await submit(planChallenge, "plan_challenger", { plan_digest: purposeDigest(planWithGap), verdict: "accept", issues: [] });
    const revision = await next();
    assert.equal(revision.progress.summary, "revise the lens plan");
    await submit(revision, "lens_designer", plan);
    const newChallenge = await next();
    assert.notEqual(laneKey(newChallenge, "plan_challenger"), laneKey(planChallenge, "plan_challenger"));
    await submit(newChallenge, "plan_challenger", { plan_digest: purposeDigest(plan), verdict: "accept", issues: [] });

    const dispatched = await next();
    assert.equal(dispatched.progress.pending_packets, 2);
    const snapshotId = purposeDigest([{ path: "ledger.js", fingerprint: hashContent(source), lines: 2, bytes: Buffer.byteLength(source) }]);
    const native = makePurposeReportBinding({ snapshotId, lens, sources: { "ledger.js": source } });
    const { schema_version, snapshot_id, question_id, revision_id, assignment_id } = native.assignment;
    const claimIdentity = { schema_version, snapshot_id, question_id, revision_id };
    const submission = { ...claimIdentity, assignment_id, submission_id: "clean-lead", inspected_sources: [first],
      evidence_ids: [], limitations: ["Display output not checked by this reviewer."], answer: {
        outcome: "clean", observations: [{ ...claimIdentity, observation_id: "one", part_id: "assessment",
          kind: "source_confirmed", statement: "total returns the input amount", source_refs: [first], evidence_refs: [] }],
        findings: [], parts: [{ part_id: "assessment", outcome: "clean", observation_ids: ["one"] }],
      },
    };
    const wide = makePurposeReportBinding({
      snapshotId, sources: { "ledger.js": source }, followupKey: "independent-discovery",
      lens: {id:"audit-wide-behavior",purpose:"Independently trace an important caller journey",
        distinct_contribution:"Fresh discovery across the entire admitted audit scope",
        nodes:[],primary_regions:[],inspect_regions:[],prompt:"Select a caller journey from the factual evidence."},
    });
    const wideId = wide.assignment;
    await submit(dispatched, "behavior", { narrative: "Verified the caller supplies an amount.", support_requests: [],
      submission: {...submission,schema_version:wideId.schema_version,snapshot_id:wideId.snapshot_id,question_id:wideId.question_id,
        revision_id:wideId.revision_id,assignment_id:wideId.assignment_id,submission_id:"discovery-"+wideId.assignment_id,answer: {
        ...submission.answer, observations: submission.answer.observations.map(row=>({...row,
          schema_version:wideId.schema_version,snapshot_id:wideId.snapshot_id,question_id:wideId.question_id,revision_id:wideId.revision_id})),
      }} });
    const leadKey = laneKey(dispatched, "lead");
    await submit(dispatched, "lead", { narrative: "Stale assignment.", submission: { ...submission, assignment_id: "stale" }, support_requests: [] });
    await assert.rejects(next, error => error.message.includes(dispatched.artifactPaths[leadKey.replace(/_prompt$/, "_results")])
      && /current issued assignment/.test(error.message));
    const prompt = await submit(dispatched, "lead", { narrative: "Checked total, not display.", submission, support_requests: [] });
    assert.ok(prompt.includes(lens.prompt));
    assert.match(prompt, /purpose-coverage-index\.json/);
    assert.match(prompt, /On demand: Exact ordered paths/);
    assert.match(prompt, /On demand: Exact native finding submission shape/);
    await submit(dispatched, "lead", { narrative: "Checked only the input.", submission, support_requests: [],
      purpose_traces: [{ id: "flow:customer-balance", status: "checked", outcome: "Amount read",
        evidence: [["input", "ledger.js", 1, 1]], path_receipts: [[0, "Amount passed onwards.", [[0, "ledger.js", 1, 1]]]] }] });
    await assert.rejects(next, /Checked purpose trace needs evidence for every node/);
    await submit(dispatched, "lead", { narrative: "Claimed the display without inspecting it.", submission, support_requests: [],
      purpose_traces: [{ id: "flow:customer-balance", status: "checked", outcome: "Converted the amount.",
        evidence: [["input", "ledger.js", 1, 1], ["output", "ledger.js", 2, 2]], path_receipts: [[0, "Amount converted.", [[0, "ledger.js", 2, 2]]]] }] });
    await assert.rejects(next, /Purpose trace needs an admitted inspected citation/);
    await submit(dispatched, "lead", { narrative: "Checked only the input.", submission, support_requests: [],
      purpose_traces: [{ id: "flow:customer-balance", status: "unresolved", outcome: "Display not yet traced.",
        evidence: [["input", "ledger.js", 1, 1]] }] });
    const nextChallenge = await next();
    assert.equal(laneKey(nextChallenge, "lead"), undefined);
    const challengeKey = laneKey(nextChallenge, "lens_challenger");
    await submit(nextChallenge, "lens_challenger", {
      narrative: "A concern was put in the wrong field.", inspected: [], followups: [], disputed_claims: ["Display may be wrong"],
    });
    await assert.rejects(next, error => error.message.includes(nextChallenge.artifactPaths[challengeKey.replace(/_prompt$/, "_results")])
      && /Unknown disputed claim.*Allowed IDs: \(none\)/.test(error.message));
    const challengePacket = nextChallenge.access.read_paths.find(path => path.endsWith("finding-contract.json"));
    const challengeAssignment = JSON.parse(await readFile(challengePacket, "utf8")).assignment;
    const { assignment_id: challengeAssignmentId, schema_version: challengeSchema, snapshot_id: challengeSnapshot,
      question_id: challengeQuestion, revision_id: challengeRevision } = challengeAssignment;
    const challengeIdentity = { schema_version: challengeSchema, snapshot_id: challengeSnapshot,
      question_id: challengeQuestion, revision_id: challengeRevision };
    const challengeClaim = { schema_version: challengeSchema, question_id: challengeQuestion, revision_id: challengeRevision,
      finding_id: "unsafely-read-missing-item", kind: "confirmed_defect", severity: "medium", confidence: "high",
      claim: "total reads amount before checking whether an item exists", consequence: "Missing item throws",
      next_step: "Handle missing input", source_refs: [first], evidence_ids: [], observation_ids: ["absent-item"], verification: [] };
    const challenging = { narrative: "A missing item throws; display is unchecked.", inspected: [first], followups: [], disputed_claims: [],
      submission: { ...challengeIdentity, assignment_id: challengeAssignmentId, submission_id: "challenger-answer",
        inspected_sources: [first], evidence_ids: [], limitations: [], answer: {
          outcome: "findings", findings: [challengeClaim], observations: [{ ...challengeIdentity, observation_id: "absent-item",
            part_id: "assessment", kind: "source_confirmed", statement: "total immediately reads item.amount",
            source_refs: [first], evidence_refs: [] }],
          parts: [{ part_id: "assessment", outcome: "findings", observation_ids: ["absent-item"] }],
        } } };
    await submit(nextChallenge, "lens_challenger", { ...challenging, inspected: [] });
    await assert.rejects(next, /candidate findings and inspection included/);
    await submit(nextChallenge, "lens_challenger", challenging);
    const gap = await next();
    assert.equal(gap.progress.summary, "inspect named remaining gaps");
    const requests = [
      { question: "Complete or explicitly leave unresolved flow:customer-balance: Customer balance",
        why: "No lead submitted a complete trace of this flow.", regions: [first, second] },
      { question: "Complete or explicitly leave unresolved module:support: Standalone release support",
        why: "No lead submitted a complete trace of this module.", regions: [] },
      { question: "Inspect the unreviewed part of this lens's primary scope.",
      why: "The lead and challenge did not report inspecting these code regions.", regions: [second] }];
    const followup = makePurposeReportBinding({ snapshotId, lens: { ...lens, primary_regions: requests.flatMap(request => request.regions) },
      sources: { "ledger.js": source }, followupKey: purposeDigest(requests) });
    const { assignment_id: followupAssignment, ...followupIdentity } = {
      ...claimIdentity, question_id: followup.question.question_id, revision_id: followup.question.revision_id,
      assignment_id: followup.assignment.assignment_id,
    };
    const discrepancy = { schema_version, question_id: followupIdentity.question_id, revision_id: followupIdentity.revision_id,
      finding_id: "display-type", kind: "confirmed_defect",
      severity: "low", confidence: "high", claim: "summary returns a string where the fixture expects a number",
      consequence: "numeric callers receive a string", next_step: "preserve the numeric return",
      source_refs: [second], evidence_ids: [], observation_ids: ["display"], verification: [] };
    const alias = { ...discrepancy, finding_id: "formatted-type", claim: "The formatting conversion changes the return type" };
    const distinct = { ...discrepancy, finding_id: "format-value", claim: "Summary also fails a distinct format contract" };
    const followupPrompt = await readFile(gap.artifactPaths[laneKey(gap, "targeted_followup")], "utf8");
    const followupSchemaPath = gap.access.read_paths.find(path => path.endsWith("followup-result-schema.json"));
    const followupSchema = await readFile(followupSchemaPath, "utf8");
    assert.ok(Buffer.byteLength(followupPrompt) < 8_000, "must not inline the full result schema");
    assert.match(followupPrompt, /sole part_id is assessment/);
    assert.doesNotMatch(followupPrompt, /Then compare with the lead's work/);
    assert.ok(followupPrompt.includes(hashContent(followupSchema)));
    assert.deepEqual(JSON.parse(followupSchema).required, ["narrative", "inspected", "unresolved"]);
    const followupPacket = gap.access.read_paths.find(path => path.endsWith("followups.json"));
    assert.ok(followupPacket);
    const queued = JSON.parse(await readFile(followupPacket, "utf8"));
    assert.deepEqual(queued.requests, requests);
    assert.deepEqual(queued.purpose_tasks.map(task => task.id), ["flow:customer-balance", "module:support"]);
    const anchorTuples = [["input", "ledger.js", 1, 1], ["output", "ledger.js", 2, 2]];
    await submit(gap, "targeted_followup", { narrative: "Checked the display return type.", inspected: [all], unresolved: [],
      purpose_traces: [
        { id: "flow:customer-balance", status: "checked", outcome: "The item amount is converted to the displayed string.",
          evidence: anchorTuples, path_receipts: [[0, "The output is a string.", [[0, "ledger.js", 2, 2]]]] },
        { id: "module:support", status: "unresolved", outcome: "No evidence of a release path in scope.", evidence: [] },
      ],
      submission: { ...followupIdentity, assignment_id: followupAssignment, submission_id: "followup-answer",
        inspected_sources: [second], evidence_ids: [], limitations: [], answer: {
          outcome: "findings", findings: [discrepancy, alias, distinct], observations: [{ ...followupIdentity, observation_id: "display",
            part_id: "assessment", kind: "source_confirmed", statement: "summary explicitly converts the amount to a string",
            source_refs: [second], evidence_refs: [] }],
          parts: [{ part_id: "assessment", outcome: "findings", observation_ids: ["display"] }],
        } } });
    const repair = await next();
    assert.equal(repair.progress.summary, "repair behavior mapping before retrying traces");
    const repairPacket = repair.access.read_paths.find(path => path.endsWith("coverage-map-repair.json"));
    const repairs = JSON.parse(await readFile(repairPacket, "utf8"));
    assert.deepEqual(repairs.map(({task}) => task.id), ["module:support"]);
    await submit(repair, "mapper", { repairs: [{ id: "module:support", action: "keep",
      reason: "The admitted code only accounts for the balance; it supplies no route to a release outcome.",
      evidence: [all] }] });
    const verification = await next();
    assert.equal(verification.progress.summary, "verify discoveries from targeted follow-up");
    const verifyKeys = Object.keys(verification.artifactPaths).filter(key => key.startsWith("purpose_claim_verifier_") && key.endsWith("_prompt"));
    assert.equal(verifyKeys.length, 2);
    const verifyKeyFor = async (findingId) => {
      for (const key of verifyKeys) {
        const prompt = await readFile(verification.artifactPaths[key], "utf8");
        const packet = verification.access.read_paths.find(p => p.endsWith("followup-claims.json") && prompt.includes(p.replaceAll("\\", "/")));
        if (packet && JSON.parse(await readFile(packet, "utf8")).some(claim => claim.finding_id === findingId)) {
          assert.match(prompt, /Re-derive the behavior from source/);
          assert.match(prompt, /Resolve the actual values and branch taken/);
          assert.match(prompt, /strongest plausible alternative/);
          assert.match(prompt, /Confirm only if both are supported/);
          assert.doesNotMatch(prompt, /Then compare with the lead's work/);
          return key;
        }
      }
      assert.fail("No verifier issued for " + findingId);
    };
    await submit(verification, "claim_verifier", { inspected: [first], decisions: [{
      claim_id: challengeClaim.finding_id, disposition: "confirmed", reason: "Nothing guards the property read.", source_refs: [first],
    }] }, await verifyKeyFor(challengeClaim.finding_id));
    await submit(verification, "claim_verifier", { inspected: [second], decisions: [discrepancy, alias, distinct].map(({ finding_id }) => ({
      claim_id: finding_id, disposition: "confirmed", reason: "The conversion determines the public return type.", source_refs: [second],
    })) }, await verifyKeyFor(discrepancy.finding_id));
    const synthesis = await next();
    const synthesisKey = laneKey(synthesis, "synthesis");
    const empty = { relationships: [], disputes: [], checks: [], unresolved: [] };
    const members = [discrepancy, alias].map(({ finding_id }) => ({ answer_id: "followup-answer", finding_id }));
    await submit(synthesis, "synthesis", { ...empty,
      disputes: [{ claim: members[0], rationale: "Unbound resolution.", disposition: "unresolved", evidence: [], check_ids: [] }] });
    await assert.rejects(next, error => error.message.includes(synthesis.artifactPaths[synthesisKey.replace(/_prompt$/, "_results")])
      && /resolution does not name an issued dispute/.test(error.message));
    const proposal = { kind: "same_defect", members, title: "One formatting conversion",
      rationale: "Both claims refer to the same return value.", differences: "The two descriptions emphasize different callers.",
      evidence: [{ source: second, establishes: "Both claims trace to the same conversion." }], check_ids: [] };
    const distinctRef = { answer_id: "followup-answer", finding_id: distinct.finding_id };
    await submit(synthesis, "synthesis", { ...empty, relationships: [proposal, ...members.map(member => ({
      ...proposal, kind: "shared_cause", members: [member, distinctRef],
    }))] });
    await assert.rejects(next, error => error.message.includes(synthesis.artifactPaths[synthesisKey.replace(/_prompt$/, "_results")])
      && /overlap/i.test(error.message));
    await submit(synthesis, "synthesis", { ...empty, relationships: [{ ...proposal, evidence: [{ ...proposal.evidence[0], source: first }] }] });
    await assert.rejects(next, /exact frozen code addressing each original claim/);
    const request = { members, regions: [second], question: "Do the two reports refer to the same conversion?" };
    await submit(synthesis, "synthesis", { ...empty, checks: [request] });
    const check = await next();
    assert.equal(check.progress.summary, "verify unresolved synthesis connections");
    await submit(check, "synthesis_check", { answer: "There is only one formatting conversion.",
      outcome: "established", inspected: [second], evidence: proposal.evidence });
    const revisited = await next();
    assert.notEqual(laneKey(revisited, "synthesis"), synthesisKey);
    await submit(revisited, "synthesis", { ...empty, relationships: [{ ...proposal, check_ids: [synthesisCheckId(request)] }] });
    const final = await next();
    assert.equal(final.status, "blocked");
    const prose = await readFile(final.artifactPaths.report, "utf8");
    assert.match(prose, /Critical flow coverage: 1\/1 checked/);
    assert.match(prose, /Off-flow purpose coverage: 0\/1 checked/);
    assert.match(prose, /No evidence of a release path in scope/);
    assert.ok(prose.includes(evidenceLimit));
    assert.match(prose, /2\/2 inspected lines/);
    assert.match(prose, /One formatting conversion.*same defect/);
    const report = JSON.parse(await readFile(final.artifactPaths.findings, "utf8"));
    assert.equal(report.question_review.completion, "incomplete");
    assert.equal(report.findings.length, 3);
    assert.ok(report.findings.some(finding => finding.question_review_sources.some(claim => claim.finding_id === challengeClaim.finding_id)));
    const merged = report.findings.find(finding => finding.question_review_sources.length === 2);
    assert.deepEqual(new Set(merged.question_review_sources), new Set([alias, discrepancy]));
    const archive = JSON.parse(await readFile(final.artifactPaths.purpose_archive, "utf8"));
    assert.equal(archive.synthesis.receipts.length, 1);
    assert.deepEqual(archive.map.evidence_limits, [evidenceLimit]);
    assert.deepEqual(archive.purpose_trace_coverage.map(row => row.id), ["flow:customer-balance", "module:support"]);
    assert.deepEqual(archive.followups[0].purpose_traces[0].evidence, anchorTuples);
    const graph = await readFile(final.artifactPaths.map, "utf8");
    assert.match(graph, /#34;balance#34;/);
    assert.ok(!graph.includes(evidenceLimit));
  } finally { await rm(root, { recursive: true, force: true }); }
});
