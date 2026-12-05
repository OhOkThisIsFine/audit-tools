import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePurposeReviewRequirements } from "../dist/audit/orchestrator/purposeChallengePolicy.js";
import { preparePurposeAuditStep } from "../dist/audit/cli/purposeAuditStep.js";
import { hashContent } from "../dist/shared/hash.js";
import { makePurposeReportBinding } from "../dist/audit/orchestrator/purposeReport.js";
import { purposeDigest } from "../dist/audit/orchestrator/purposePlanning.js";

const a = { path: "record.js", start_line: 1, end_line: 1 };
const b = { ...a, start_line: 2, end_line: 2 };
const map = { goal: "Show a record", nodes: [
  { id: "entry", kind: "start", purpose: "Read record", regions: [a] },
  { id: "response", kind: "outcome", purpose: "Show record", regions: [b] },
], edges: [{ from: "entry", to: "response", when: "record exists" }],
critical_traces: [{ flow_id: "display", paths: [["entry", "response"]] }] };
const flow = { id: "flow:display", kind: "flow", title: "Display", paths: [["entry", "response"]],
  transitions: map.edges, nodes: map.nodes };
const lens = { id: "reader", purpose: "Read input", distinct_contribution: "Input correctness",
  nodes: ["entry"], primary_regions: [a], inspect_regions: [], prompt: "Read input." };
const final = { ...lens, id: "response", nodes: ["response"], primary_regions: [b] };

test("explicit independence and optional-challenge opt-out are distinct commitments", () => {
  const requested = resolvePurposeReviewRequirements({audit_review:{
    independently_review_plan_and_primaries:true,skip_optional_challenges:true,
    coverage:"comprehensive",questions:["Could preserving state make failures safer?"],
  }});
  assert.equal(requested.independent,true);
  assert.equal(requested.optionalChallenge,false);
  assert.equal(requested.coverage,"comprehensive");
  assert.deepEqual(requested.questions,["Could preserving state make failures safer?"]);
  assert.equal(resolvePurposeReviewRequirements(undefined,"full").independent,true);
  assert.equal(resolvePurposeReviewRequirements(undefined,"none").optionalChallenge,false);
});

test("native purpose workflow skips optional challenges without skipping mechanical ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "purpose-selective-"));
  try {
    const source = "export const a = 1;\nexport const b = a;\n";
    await writeFile(join(root, a.path), source);
    const artifactsDir = join(root, "audit");
    await mkdir(join(artifactsDir, "purpose-review"), {recursive:true});
    await writeFile(join(artifactsDir, "purpose-review", "workflow.json"), JSON.stringify({version:1,strategy:"legacy"}));
    const bundle = {
      repo_manifest: { files: [{ path: a.path, hash: hashContent(source) }] },
      file_disposition: { files: [{ path: a.path, status: "included" }] },
      critical_flows: { flows: [{ id: "display", name: "Display", entrypoints: [a.path], paths: [a.path], concerns: [] }] },
    };
    const next = (challengeMode) => preparePurposeAuditStep({ root, sourceRoot: root, artifactsDir, bundle, challengeMode });
    async function submit(step, role, result) {
      const key = Object.keys(step.artifactPaths).find(key => key.startsWith("purpose_" + role + "_") && key.endsWith("_prompt"));
      assert.ok(key);
      const body = await readFile(step.artifactPaths[key], "utf8");
      const digest = body.match(/"prompt_sha256": "([a-f0-9]{64})"/)?.[1];
      assert.ok(digest);
      await writeFile(step.artifactPaths[key.replace(/_prompt$/, "_results")], JSON.stringify({
        contract_version: "review-submission/v1", prompt_sha256: digest,
        review: { mode: "independent", reason: "Synthetic independent audit fixture" }, result,
      }));
    }
    await submit(await next(), "mapper", map);
    await submit(await next(), "lens_designer", { lenses: [lens] });
    const revised = await next();
    assert.equal(revised.progress.summary, "revise the lens plan");
    assert.doesNotMatch(revised.prompt, /Independent lens-plan challenger/);
    await submit(revised, "lens_designer", { lenses: [lens, final] });
    const without = await next("none");
    assert.equal(without.progress.summary, "review primary questions and independent caller behavior");
    assert.equal(without.progress.pending_packets, 3);
    const snapshotId = purposeDigest([{ path: a.path, fingerprint: hashContent(source), lines: 2, bytes: Buffer.byteLength(source) }]);
    for (const [i, owner] of [lens, final].entries()) {
      const native = makePurposeReportBinding({ snapshotId, lens: owner, sources: { [a.path]: source } });
      const { schema_version, snapshot_id, question_id, revision_id, assignment_id } = native.assignment;
      const identity = { schema_version, snapshot_id, question_id, revision_id };
      const scope = [a, b][i];
      const leadStep = await next("none");
      const response = {
        narrative: "Inspected assigned lines.",
        support_requests: [],
        submission: { ...identity, assignment_id, submission_id: owner.id + "-answer", inspected_sources: [scope],
          evidence_ids: [], limitations: [], answer: {
            outcome: "clean", observations: [{ ...identity, observation_id: "one", part_id: "assessment",
              kind: "source_confirmed", statement: "Read the assigned value.", source_refs: [scope], evidence_refs: [] }],
            findings: [], parts: [{ part_id: "assessment", outcome: "clean", observation_ids: ["one"] }],
          },
        },
      };
      if (i === 1) {
        await submit(leadStep, "lead", { ...response, submission: { ...response.submission, submission_id: lens.id + "-answer" } });
        await assert.rejects(() => next("none"), /Duplicate native submission_id.*Correct the later bound answer/);
      }
      await submit(leadStep, "lead", response);
    }
    const wide = makePurposeReportBinding({ snapshotId, sources: { [a.path]: source }, followupKey:"independent-discovery",
      lens:{id:"audit-wide-behavior",purpose:"Independently trace an important caller journey",
        distinct_contribution:"Fresh discovery across the entire admitted audit scope",nodes:[],primary_regions:[],inspect_regions:[],
        prompt:"Select a caller journey from the factual evidence."} }).assignment;
    const {schema_version,snapshot_id,question_id,revision_id,assignment_id}=wide;
    const identity={schema_version,snapshot_id,question_id,revision_id};
    await submit(await next("none"), "behavior", {narrative:"Read the caller entry.",support_requests:[],submission:{
      ...identity,assignment_id,submission_id:"discovery-"+assignment_id,inspected_sources:[a],evidence_ids:[],limitations:[],
      answer:{outcome:"clean",findings:[],observations:[{...identity,observation_id:"one",part_id:"assessment",
        kind:"source_confirmed",statement:"Read the caller entry.",source_refs:[a],evidence_refs:[]}],
        parts:[{part_id:"assessment",outcome:"clean",observation_ids:["one"]}]},
    }});
    const gaps = await next("none");
    assert.equal(gaps.progress.summary, "inspect named remaining gaps");
    await submit(gaps, "targeted_followup", { narrative: "Followed the display path.", inspected: [a, b], unresolved: [],
      purpose_traces: [{ id: flow.id, status: "checked", outcome: "Display uses input.",
        evidence: [["entry", a.path, 1, 1], ["response", b.path, 2, 2]],
        path_receipts: [[0, "Display uses input.", [[0, b.path, 2, 2]]]] }] });
    const synthesis = await next("none");
    assert.equal(synthesis.progress.summary, "synthesize findings and resolve evidence-backed relationships");
    await submit(synthesis, "synthesis", { relationships: [], disputes: [], checks: [], unresolved: [] });
    const complete = await next("none");
    assert.equal(complete.status, "complete");
    const archive = JSON.parse(await readFile(complete.artifactPaths.purpose_archive, "utf8"));
    assert.deepEqual(archive.challenges, [null, null]);
    assert.deepEqual(archive.challenge_policy.lenses.map(item => [item.id, item.selected]), [["reader", false], ["response", false]]);
    assert.match(await readFile(complete.artifactPaths.report, "utf8"), /Critical flow coverage: 1\/1 checked/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
