import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePurposeAuditStep } from "../dist/audit/cli/purposeAuditStep.js";
import { hashContent } from "../dist/shared/hash.js";
import { makePurposeReportBinding } from "../dist/audit/orchestrator/purposeReport.js";
import { purposeDigest } from "../dist/audit/orchestrator/purposePlanning.js";

const source = "export const total = (item) => item.amount;\nexport const summary = (item) => String(total(item));\n";
const first = { path: "ledger.js", start_line: 1, end_line: 1 };
const second = { path: "ledger.js", start_line: 2, end_line: 2 };
const all = { ...first, end_line: 2 };
const map = { goal: "Show a customer a balance", nodes: [
  { id: "input", purpose: "Receive an item", kind: "start", regions: [first] },
  { id: "output", purpose: 'Show a "balance" [end]', kind: "outcome", regions: [second] },
], edges: [{ from: "input", to: "output", when: "an item exists" }] };
const lens = { id: "behavior", purpose: "Check the balance matches its source", distinct_contribution: "Traces the display handoff",
  nodes: ["input", "output"], primary_regions: [all], inspect_regions: [], prompt: "Trace the displayed amount from the input." };
const plan = { lenses: [lens] };

const laneKey = (step, role) => Object.keys(step.artifactPaths).find(key => key.startsWith("purpose_" + role + "_") && key.endsWith("_prompt"));
async function submit(step, role, result) {
  const key = laneKey(step, role);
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
    await mkdir(artifactsDir);
    await writeFile(join(root, "ledger.js"), source);
    const bundle = {
      repo_manifest: { files: [{ path: "ledger.js", hash: hashContent(source) }] },
      file_disposition: { files: [{ path: "ledger.js", status: "included" }] },
    };
    const next = () => preparePurposeAuditStep({ root, sourceRoot: root, artifactsDir, bundle });
    const mapper = await next();
    assert.equal(mapper.progress.pending_packets, 1);
    assert.equal(laneKey(await next(), "mapper"), laneKey(mapper, "mapper"));
    await submit(mapper, "mapper", map);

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
    const prompt = await submit(dispatched, "lead", { narrative: "Checked total, not display.", submission, support_requests: [] });
    assert.ok(prompt.includes(lens.prompt));
    const nextChallenge = await next();
    assert.equal(laneKey(nextChallenge, "lead"), undefined);
    await submit(nextChallenge, "lens_challenger", { narrative: "Display is unchecked.", inspected: [], followups: [], disputed_claims: [] });
    await submit(nextChallenge, "peer", { comparison: "No relevant peer evidence in this synthetic test." });
    const gap = await next();
    assert.equal(gap.progress.summary, "inspect named remaining gaps");
    await submit(gap, "lens_challenger", { narrative: "summary formats the same amount.", inspected: [second], unresolved: [] });
    const synthesis = await next();
    await submit(synthesis, "synthesis", { narrative: "Both code regions checked.", unresolved_lens_ids: [], resolved_disputes: [], unresolved: [] });
    const final = await next();
    assert.equal(final.status, "complete");
    assert.match(await readFile(final.artifactPaths.report, "utf8"), /2\/2 inspected lines/);
    assert.equal(JSON.parse(await readFile(final.artifactPaths.findings, "utf8")).question_review.completion, "complete");
    assert.match(await readFile(final.artifactPaths.map, "utf8"), /#34;balance#34;/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
