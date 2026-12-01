// sites-pinned: tests/purpose-workflow.test.mjs
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { renderFanoutExecutionLines, toPromptPathToken, readAuditReadState, auditFindingsPath, auditReportPath, promotedAuditFindingsPath, promotedAuditReportPath } from "audit-tools/shared";
import { writeTextFile, writeJsonFile, readOptionalJsonFile } from "../../shared/io/json.js";
import { resolveContainedPath } from "../../shared/submission/submissionIdentity.js";
import { hashContent } from "../../shared/hash.js";
import type { ArtifactBundle } from "../io/artifacts.js";
import { resolveAuditScope } from "../orchestrator/scope.js";
import { reviewSourceScope } from "../orchestrator/reviewSourceScope.js";
import {
  PurposeMapSchema, PurposePlanSchema, PurposePlanChallengeSchema,
  canonicalPurposeLensId, inspectPurposeMap, inspectPurposePlan, purposeDigest, purposeLensPolicy, purposeMermaid,
  PurposeCustomQuestionResultsSchema, validatePurposeCustomQuestionResults,
} from "../orchestrator/purposePlanning.js";
import { acceptPurposeSubmission, buildPurposeReport, makePurposeReportBinding, purposeSubmissionJsonSchema } from "../orchestrator/purposeReport.js";
import { purposeRoleGuidance } from "../orchestrator/purposeRoleGuidance.js";
import {
  acceptPurposeSupport, verifyPurposeSupport, PurposeSupportResultSchema, PurposeSupportVerificationSchema,
} from "../orchestrator/purposeFollowup.js";
import type { ReviewFindingHold } from "../../shared/types/questionReviewReport.js";
import { buildPurposeSynthesisIndex } from "../orchestrator/purposeSynthesisIndex.js";
import { decidePurposePlanChallenge, decidePurposeLensChallenge,
  type PurposeChallengeMode } from "../orchestrator/purposeChallengePolicy.js";
import {
  PurposeSynthesisSchema, PurposeSynthesisCheckSchema, synthesisCheckId, validatePurposeSynthesis,
  validatePurposeSynthesisCheck, renderPurposeSynthesis, type SynthesisCheckReceipt,
} from "../orchestrator/purposeSynthesis.js";
import { measurePurposeCoverage, type SourceInventory } from "../orchestrator/purposeCoverage.js";
import { nearestPurposeLens, purposeObligations, purposeTraceCoverage, PurposeTraceSchema,
  validatePurposeTraces, type PurposeObligation } from "../orchestrator/purposeFlowCoverage.js";
import { materializeFanoutLanes, type FanoutLaneSpec } from "./fanoutLanes.js";
import { AUDIT_GATE_SUBMISSION_SCOPE, laneSubmissionPath } from "./laneSubmissions.js";
import { readAuditReviewSubmission, ReviewUnavailableError } from "./reviewSubmission.js";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import { promoteCompletedReport } from "./nextStepHelpers.js";
import { renderAuditCommand } from "./prompts.js";
import { SEMANTIC_REVIEW_DEMAND } from "../../shared/types/stepContract.js";
import { readRunSnapshotLinks } from "../io/runSnapshot.js";
import { readAnalyzerCoverageGaps } from "../orchestrator/analyzerCalibration.js";
import type { writeCurrentStep } from "./steps.js";

type Step = Parameters<typeof writeCurrentStep>[0];
type Role = keyof typeof purposeRoleGuidance;
const ref = z.strictObject({ path: z.string(), start_line: z.number().int().positive(), end_line: z.number().int().positive() });
const nonblank = z.string().trim().min(1);
const exactId = z.string().min(1);
const SupportSchema = z.strictObject({ question: nonblank, why: nonblank, regions: z.array(ref) });
const LeadSchema = z.strictObject({
  narrative: nonblank,
  support_requests: z.array(SupportSchema),
  purpose_traces: z.array(PurposeTraceSchema).optional(),
  custom_question_results: PurposeCustomQuestionResultsSchema.optional(),
  submission: z.unknown(),
});
const ChallengerSchema = z.strictObject({
  narrative: nonblank, inspected: z.array(ref), followups: z.array(SupportSchema),
  disputed_claims: z.array(exactId), submission: z.unknown().optional(),
});
const PeerSchema = z.strictObject({ comparison: nonblank });
const json = (data: unknown) => JSON.stringify(data, null, 2);
const packet = (filename: string, label: string, data: unknown, optional = false) => ({ filename, label, text: json(data), optional });
const schemaInstructions = (schema: z.ZodType) => "\n\nReturn a JSON result matching this schema:\n\n```json\n" +
  json(z.toJSONSchema(schema)) + "\n```";
const traceInstructions = "Use exact task and node IDs. Each checked trace needs an inspected [node ID, path, start line, end line] anchor overlapping each node's issued source regions. For a checked flow, include path_receipts: one [path index, observed path outcome, [[edge index, path, start line, end line], ...]] per issued path, with an inspected anchor overlapping a mapped endpoint at each transition. Both indices are zero-based into the supplied paths and their consecutive edges. Mark partial or unanchored work unresolved; never guess an unmapped path.";

export async function preparePurposeAuditStep(opts: {
  root: string; sourceRoot: string; artifactsDir: string; bundle: ArtifactBundle; since?: string;
  challengeMode?: PurposeChallengeMode;
}): Promise<Step> {
  const { root, sourceRoot, artifactsDir, bundle, since, challengeMode = "selective" } = opts;
  const scope = await resolveAuditScope({ root: sourceRoot, since, bundle });
  const admitted = reviewSourceScope(bundle, scope);
  const paths = admitted.includedSourcePaths;
  if (paths.length !== admitted.allowedSourcePaths.length) {
    throw new Error("Purpose review cannot proceed: admitted scope has files without fingerprints.");
  }
  const sources: SourceInventory = Object.create(null);
  const inventory = [];
  for (const path of paths) {
    const bytes = await readFile(resolveContainedPath(sourceRoot, join(sourceRoot, path), "frozen source reference"));
    const file = admitted.files.get(path);
    const rendered = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n/g, "\n");
    if (file?.hash !== hashContent(bytes) && file?.hash !== hashContent(rendered)) {
      throw new Error("Frozen purpose-review source changed: " + path);
    }
    sources[path] = rendered;
    inventory.push({ path, fingerprint: hashContent(bytes), lines: rendered.length ? rendered.split("\n").length - Number(rendered.endsWith("\n")) : 0, bytes: Buffer.byteLength(rendered) });
  }
  const snapshot = purposeDigest(inventory);
  const critical = bundle.critical_flows?.flows ?? [];
  const base = purposeDigest({
    snapshot, scope, intent: bundle.intent_checkpoint,
    evidence: bundle.external_analyzer_results, acquisition: bundle.external_analyzer_acquisition, graph: bundle.graph_bundle, critical,
  });
  const index = packet("purpose-inventory.json", "Frozen review inventory, source coordinates, and confirmed audit intent", {
    snapshot, files: inventory, scope, intent: bundle.intent_checkpoint,
  });
  const evidence = ["external_analyzer_results.json", "external_analyzer_acquisition.json", "graph_bundle.json"];
  const evidencePaths = evidence.filter(name => {
    if (name === evidence[0]) return bundle.external_analyzer_results !== undefined;
    if (name === evidence[1]) return bundle.external_analyzer_acquisition !== undefined;
    return bundle.graph_bundle !== undefined;
  }).map(name => join(artifactsDir, name));

  function lane(role: Role, input: unknown, label: string, body: string, schema: z.ZodType | string, context: FanoutLaneSpec["generatedContext"] = [], key = "", withEvidence = false): FanoutLaneSpec {
    const promptText = purposeRoleGuidance[role] + "\n\n" + body + (typeof schema === "string" ? "\n\n" + schema : schemaInstructions(schema));
    const revision = purposeDigest({ base, role, input, key, promptText, context });
    return {
      id: "purpose_" + role + "_" + revision.slice(0, 24),
      label, promptFilename: role + ".md",
      promptText,
      semanticInputRevision: revision, generatedContext: context,
      contextPaths: withEvidence ? evidencePaths : [],
      fileCount: paths.length, ...SEMANTIC_REVIEW_DEMAND,
    };
  }
  const read = async <T>(spec: FanoutLaneSpec, schema: z.ZodType<T>, validate?: (result: T) => void | Promise<void>): Promise<T | undefined> => {
    const path = laneSubmissionPath(artifactsDir, spec.id);
    try {
      if (await readOptionalJsonFile(path) === undefined) return undefined;
      const result = schema.parse(await readAuditReviewSubmission(path, artifactsDir, spec.id, spec.semanticInputRevision));
      await validate?.(result);
      return result;
    } catch (error) {
      if (error instanceof ReviewUnavailableError) throw error;
      throw new Error("Purpose review: repair the result at " + path + " before continuing. " +
        (error instanceof Error ? error.message : String(error)), { cause: error });
    }
  };
  async function emit(stage: string, specs: FanoutLaneSpec[], detail: readonly string[] = []): Promise<Step> {
    const dispatch = await materializeFanoutLanes({
      sourceRoot, artifactsDir, lanes: specs, runId: AUDIT_GATE_SUBMISSION_SCOPE,
    });
    const command = renderAuditCommand(["next-step", "--root", root, "--artifacts-dir", artifactsDir, ...(since ? ["--since", since] : [])]);
    return {
      repoRoot: root, artifactsDir, runId: null, stepKind: "purpose_review", status: "ready",
      prompt: ["# Purpose audit: " + stage,
        "Dispatch the pending prompt files to fresh independent agents. Pass the paths without reading or rewriting their contents. Do not do the reviews yourself.",
        ...detail,
        ...renderFanoutExecutionLines({ lanes: dispatch.pendingLanes.map(item => ({
          label: item.label, promptPath: item.promptPath, resultPath: item.resultPath,
          demand: item.demand, reviewRequirement: item.reviewRequirement,
        })) }),
        "After all pending responses land, run:", command,
      ].join("\n\n"),
      stopCondition: "Await the outstanding independent work, then follow the next issued step.",
      artifactPaths: dispatch.artifactPaths,
      access: { read_paths: dispatch.readPaths, write_paths: dispatch.writePaths },
      allowedCommands: [command],
      submissionShortfall: dispatch.shortfall,
      progress: { summary: stage, pending_packets: dispatch.pendingLanes.length },
    };
  }

  const mapper = lane("mapper", null, "Purpose mapper",
    "Use the frozen inventory as scope authority. Regions are inclusive, 1-based repo-relative line ranges. In critical_traces, reuse every supplied critical flow ID. For each, give ordered paths along actual chart edges from a start to an observable outcome, including material alternate or early exits. Add an independently justified critical flow only with additional_reason. If an existing flow cannot be linked, use empty paths and explain the missing link in uncertainty. Do not force routine supporting modules into critical flows.", PurposeMapSchema,
    [index, packet("critical-flows.json", "Already identified critical flows", critical)], "", true);
  const map = await read(mapper, PurposeMapSchema, result => { inspectPurposeMap(result, sources); purposeObligations(result, critical); });
  if (!map) return emit("map business purpose", [mapper]);
  const mapping = inspectPurposeMap(map, sources);
  const obligations = purposeObligations(map, critical);
  const purposeDir = join(artifactsDir, "purpose-review");
  await writeTextFile(join(purposeDir, "purpose-map.mmd"), purposeMermaid(map));
  await writeJsonFile(join(purposeDir, "purpose-map.json"), map);
  const mapAsset = packet("purpose-map.json", "Purpose map and unmapped regions (still in scope)", { map, unmapped: mapping.uncovered });
  const policy = purposeLensPolicy(bundle.intent_checkpoint, sources);
  const policyAsset = packet("lens-policy.json", "Confirmed exact lens selection, exclusions, and custom questions", policy);

  const designer = lane("lens_designer", map, "Lens designer",
    "Read lens-policy.json. If include is present, issue exactly those lens IDs; never issue an excluded lens. Otherwise choose project-specific lenses. Put each confirmed custom source region in that lens's primary or inspect regions. primary_regions are exclusive ownership; inspect_regions can overlap. Author the exact prompt for each lead, but do not preassign critical flows. Code off those flows still needs review.", PurposePlanSchema, [index, mapAsset, policyAsset], "", true);
  let plan = await read(designer, PurposePlanSchema);
  if (!plan) return emit("design lenses and write exact prompts", [designer]);

  // Mechanical ownership is mandatory. If challenged, a revised plan gets
  // a fresh independent check against the exact changed proposal.
  const seen = new Set<string>();
  const planChallenges: Array<ReturnType<typeof decidePurposePlanChallenge> & { plan_digest: string }> = [];
  let sizing;
  for (;;) {
    sizing = inspectPurposePlan(plan, map, sources, policy);
    if (seen.has(sizing.plan_digest)) throw new Error("Lens-plan revision repeated a challenged proposal without changing it.");
    seen.add(sizing.plan_digest);
    const proposal = packet("lens-plan.json", "Exact authored prompts, coverage and workload", { plan, ...sizing });
    const misses = sizing.ownership.uncovered.length;
    const conflicts = sizing.ownership.multiply_owned.length;
    const lensIssues = sizing.lens_selection_issues;
    const selected = decidePurposePlanChallenge(challengeMode, plan.lenses, obligations);
    const selection = !selected.selected && planChallenges.some(item => item.selected)
      ? { selected: true, reasons: ["recheck-challenged-plan-revision"] } : selected;
    planChallenges.push({ plan_digest: sizing.plan_digest, ...selection });
    const challenger = lane("plan_challenger", plan, "Independent lens-plan challenger",
      "Read the exact authored prompts. Review only material gaps; do not require advance ownership of critical flows. Return the supplied plan_digest. Accept uses issues: []; revise must list unresolved blocking objections. A plan with a lens selection issue or any unowned or multiply-owned primary region cannot be accepted." +
      (challengeMode === "selective" ? "\nFocus on these selection reasons: " + selection.reasons.join(", ") + "." : ""),
      PurposePlanChallengeSchema, [index, mapAsset, policyAsset, proposal], "", true);
    const verdict = selection.selected ? await read(challenger, PurposePlanChallengeSchema) : undefined;
    if (selection.selected && !verdict) return emit("challenge lens selection, prompts and coverage", [challenger],
      ["Challenge reason: " + selection.reasons.join(", ")]);
    if (verdict && verdict.plan_digest !== sizing.plan_digest) throw new Error("Lens-plan verdict refers to different prompt bytes.");
    if (verdict?.verdict !== "revise" && !misses && !conflicts && !lensIssues.length) break;
    const revision = lane("lens_designer", { plan, verdict }, "Lens-plan revision",
      "Revise the complete proposal. Address the independent critique, all lens-selection issues, and all mechanical ownership gaps. Do not resubmit the same plan.", PurposePlanSchema,
      [index, mapAsset, policyAsset, proposal, ...(verdict ? [packet("plan-critique.json", "Independent challenge", verdict)] : [])], "revision", true);
    const revised = await read(revision, PurposePlanSchema);
    if (!revised) return emit("revise the lens plan", [revision]);
    plan = revised;
  }

  const bindings = plan.lenses.map(lens => makePurposeReportBinding({ snapshotId: snapshot, lens, sources }));
  const flowIndex = packet("purpose-coverage-index.json", "All flow and standalone-node IDs, with compact path boundaries", obligations.map(task => ({
    id: task.id, kind: task.kind, title: task.title, uncertainty: task.uncertainty,
    nodes: task.nodes.map(node => node.id),
    paths: task.paths.map(path => [path[0], path.at(-1), path.length - 1]),
  })));
  const flowPacket = packet("purpose-coverage.json", "Exact ordered paths, edges, and source regions; select only the relevant task IDs", obligations, true);
  const findingSchema = packet("finding-schema.json", "Exact native finding submission shape; read when emitting findings or resolving field questions", purposeSubmissionJsonSchema(), true);
  const leads = plan.lenses.map((lens, index) => {
    const slice = { goal: map.goal, nodes: map.nodes.filter(node => lens.nodes.includes(node.id)),
      edges: map.edges.filter(edge => lens.nodes.includes(edge.from) || lens.nodes.includes(edge.to)) };
    const definitions = policy.custom.filter(definition => definition.lens === canonicalPurposeLensId(lens.id));
    return lane("lead", lens, "Lens lead: " + lens.id,
      "Apply the lens assignment. Choose relevant flows from the compact index, then consult exact detail for only those flows and trace their paths end to end. Different lenses may ask different questions about the same flow. Review relevant off-flow nodes for purpose and reachability without inventing a flow. " + traceInstructions + " Record all cited lines in inspected_sources; keep support requests separate." +
      (definitions.length ? " In custom_question_results include every confirmed question_key and part_id exactly once. Answer from the issued anchors and cite personally inspected code; if unresolved, state the missing evidence in outcome. Use the native assessment part for formal observations and findings." : " Omit custom_question_results.") + "\n\n# Approved assignment\n\n" + lens.prompt,
      LeadSchema, [
        packet("lens-scope.json", "Lens assignment and purpose map slice", { ...lens, prompt: undefined, map: slice }),
        ...(definitions.length ? [packet("custom-lens.json", "Exact operator-confirmed questions, parts, expectations and source anchors", definitions)] : []),
        flowIndex, flowPacket, findingSchema,
        packet("finding-contract.json", "Native submission binding and empty-answer template; use finding-schema.json for exact finding fields", {
          question: bindings[index]!.question, assignment_id: bindings[index]!.assignment.assignment_id,
          empty_submission: { schema_version: bindings[index]!.question.schema_version, snapshot_id: snapshot,
            question_id: bindings[index]!.question.question_id, revision_id: bindings[index]!.question.revision_id,
            assignment_id: bindings[index]!.assignment.assignment_id,
            submission_id: "<stable unique submission ID>", inspected_sources: [], evidence_ids: [], limitations: [],
            answer: { outcome: "clean", observations: [], findings: [], parts: [{ part_id: "assessment", outcome: "clean", observation_ids: [] }] },
          },
        }),
      ], lens.id, true);
  });
  const peer = lane("peer", map, "Independent peer comparison",
    "Return a cited comparison with specific costs, benefits, and limits. This work runs alongside lens review and does not substitute for source coverage.", PeerSchema, [mapAsset]);
  const acceptedAt = new Date().toISOString();
  const acceptedLeads: Array<ReturnType<typeof acceptPurposeSubmission>["record"]["submission"] | undefined> = [];
  const [leadResults, peerResult] = await Promise.all([
    Promise.all(leads.map((spec, i) => read(spec, LeadSchema, lead => {
      const outcome = acceptPurposeSubmission(bindings[i]!, lead.submission, acceptedAt);
      if (outcome.kind !== "accepted") throw new Error("Lens " + plan.lenses[i]!.id + ": native answer was not accepted.");
      acceptedLeads[i] = outcome.record.submission;
      const inspected = outcome.record.submission.inspected_sources.map(source => ({
        path: source.path, start_line: source.start_line!, end_line: source.end_line!,
      }));
      const definitions = policy.custom.filter(definition => definition.lens === canonicalPurposeLensId(plan.lenses[i]!.id));
      validatePurposeCustomQuestionResults(definitions, lead.custom_question_results ?? [], inspected, sources);
      validatePurposeTraces(obligations, lead.purpose_traces ?? [], inspected);
    }))), read(peer, PeerSchema),
  ]);
  const answerLocations = new Map<string, string>();
  function registerAnswer(id: string, spec: FanoutLaneSpec) {
    const location = laneSubmissionPath(artifactsDir, spec.id);
    const prior = answerLocations.get(id);
    if (prior) throw new Error(`Duplicate native submission_id ${JSON.stringify(id)} in ${prior} and ${location}. Correct the later bound answer before continuing.`);
    answerLocations.set(id, location);
  }
  acceptedLeads.forEach((answer, i) => { if (answer) registerAnswer(answer.submission_id, leads[i]!); });
  const lensDecisions = plan.lenses.map((lens, index) => {
    const lead = leadResults[index];
    const submission = acceptedLeads[index];
    return lead && submission ? decidePurposeLensChallenge(challengeMode, plan.lenses, lens, obligations,
      { submission, support: lead.support_requests, traces: lead.purpose_traces ?? [] }) : undefined;
  });
  const challenges = plan.lenses.flatMap((lens, index) => {
    const lead = leadResults[index];
    const claimIds = acceptedLeads[index]?.answer.findings.map(finding => finding.finding_id);
    const selection = lensDecisions[index];
    if (!lead || !claimIds || !selection?.selected) return [];
    const binding = makePurposeReportBinding({ snapshotId: snapshot, sources, followupKey: "challenge",
      lens: { ...lens, primary_regions: [...lens.primary_regions, ...lens.inspect_regions], inspect_regions: [] } });
    return [{ lens, leadIndex: index, claimIds, binding, lane: lane("lens_challenger", { lens, lead }, "Independent lens challenge: " + lens.id,
      "Review the lead response using the approved prompt and frozen evidence. Inspect material paths yourself, check support requests, and preserve unresolved disputes. In disputed_claims use only exact IDs from disputed_claim_ids_allowed, once each. Put questions and uncertain concerns in narrative or followups. If you found a distinct source-confirmed defect within your assigned regions, include it as an optional native submission using the attached binding and assessment part. Record its cited source in inspected. It will be independently verified. Do not duplicate lead claims or include prose-only suspicions in the submission." +
      (challengeMode === "selective" ? "\nFocus on these selection reasons: " + selection.reasons.join(", ") + "." : ""),
      'Return result keys narrative (string), inspected (array of {path,start_line,end_line}), followups (array of {question,why,regions}), disputed_claims (array of exact claim IDs), and optionally submission (see finding-contract.json). Use empty arrays when appropriate; see challenge-schema.json if needed.', [
        packet("lead-review.json", "Approved prompt, lead output, and exact disputable IDs", { lens, lead, disputed_claim_ids_allowed: claimIds }),
        packet("challenge-schema.json", "Exact JSON schema for this challenge result", z.toJSONSchema(ChallengerSchema), true),
        packet("finding-contract.json", "Native finding binding if nominating a new candidate; use finding-schema.json for its shape", { question: binding.question,
          assignment: binding.assignment }, true), findingSchema,
      ], lens.id, true) }];
  });
  const challengeSubmissions: Array<ReturnType<typeof acceptPurposeSupport>> = [];
  const challengesRead = await Promise.all(challenges.map(({ lane: spec, lens, claimIds, binding }, i) => read(spec, ChallengerSchema, result => {
    challengeSubmissions[i] = acceptPurposeSupport(binding, result, sources, acceptedAt);
    if (new Set(result.disputed_claims).size !== result.disputed_claims.length) {
      throw new Error("Duplicate disputed claim IDs for " + lens.id + ".");
    }
    for (const claim of result.disputed_claims) {
      if (!claimIds.includes(claim)) {
        throw new Error("Unknown disputed claim " + JSON.stringify(claim) + " for " + lens.id +
          ". Allowed IDs: " + (claimIds.join(", ") || "(none)") + ".");
      }
    }
    measurePurposeCoverage(sources, [{ owner: "challenge:" + lens.id, regions: result.inspected }]);
  })));
  const pending = [...leads.filter((_, index) => !leadResults[index]),
    ...challenges.filter((_, index) => !challengesRead[index]).map(item => item.lane),
    ...(!peerResult ? [peer] : [])];
  if (pending.length) return emit(challengeMode === "none" ? "review lenses and compare peers" : "review lenses, challenge completed leads, and compare peers", pending,
    sizing.leads.map(lead => lead.id + ": " + lead.authored_prompt_bytes + " authored prompt bytes; " + lead.expected_source_bytes + " unique assigned source bytes."));
  const challengeByLens = new Map(challenges.map((entry, i) => [entry.lens.id, { ...entry, result: challengesRead[i]! }] as const));
  const challengePolicy = { mode: challengeMode, plan: planChallenges,
    lenses: plan.lenses.map((lens, i) => ({ id: lens.id, ...lensDecisions[i]! })) };
  const claimed = [...plan.lenses.map((lens, i) => ({
    owner: lens.id, regions: acceptedLeads[i]!.inspected_sources.map(source => ({
      path: source.path, start_line: source.start_line!, end_line: source.end_line!,
    })),
  })), ...challenges.map(({ lens }, i) => ({ owner: "challenge:" + lens.id, regions: challengesRead[i]!.inspected }))];
  const preliminary = measurePurposeCoverage(sources, claimed);
  const leadTraces = plan.lenses.map((lens, i) => ({ reviewer: lens.id, traces: leadResults[i]!.purpose_traces ?? [] }));
  const missing = purposeTraceCoverage(obligations, leadTraces).filter(row => !row.checked_by.length);
  const gapTasks = new Map<number, PurposeObligation[]>();
  for (const gap of missing) {
    const task = obligations.find(item => item.id === gap.id)!;
    if (task.kind === "flow" && !task.paths.length) continue; // Mapping failure is a report limitation, not an empty trace request.
    const i = nearestPurposeLens(task, plan.lenses);
    const tasks = gapTasks.get(i) ?? [];
    tasks.push(task);
    gapTasks.set(i, tasks);
  }
  const support = plan.lenses.flatMap((lens, i) => {
    const requests = [...leadResults[i]!.support_requests, ...(challengeByLens.get(lens.id)?.result.followups ?? [])];
    const tasks = gapTasks.get(i) ?? [];
    for (const task of tasks) requests.push({
      question: "Complete or explicitly leave unresolved " + task.id + ": " + task.title,
      why: "No lead submitted a complete trace of this " + task.kind + ".",
      regions: task.nodes.flatMap(node => node.regions),
    });
    const missed = lens.primary_regions.flatMap(owned => preliminary.uncovered.filter(region =>
      region.path === owned.path && region.start_line <= owned.end_line && region.end_line >= owned.start_line
    ).map(region => ({ path: owned.path, start_line: Math.max(owned.start_line, region.start_line),
      end_line: Math.min(owned.end_line, region.end_line) })));
    if (missed.length) requests.push({ question: "Inspect the unreviewed part of this lens's primary scope.",
      why: "The lead and challenge did not report inspecting these code regions.", regions: missed });
    if (!requests.length) return [];
    const regions = requests.flatMap(request => request.regions);
    measurePurposeCoverage(sources, [{ owner: lens.id, regions }]);
    const binding = makePurposeReportBinding({
      snapshotId: snapshot, lens: { ...lens, primary_regions: regions, inspect_regions: [] }, sources,
      followupKey: purposeDigest(requests),
    });
    const spec = lane("targeted_followup", { lens, requests }, "Targeted follow-up: " + lens.id,
      "Answer only attached requests. Report only actual inspection in inspected, as repo-relative inclusive 1-based ranges. " + traceInstructions + " Use each issued task ID at most once; omit purpose_traces if no tasks were issued.",
      [
        "Use this compact result inside the bound review envelope:",
        '{"narrative":"What the inspection established","inspected":[{"path":"relative/file","start_line":1,"end_line":1}],"unresolved":[]}',
        'Optional trace entry: {"id":"issued-task-id","status":"unresolved","evidence":[],"outcome":"Explain the unresolved gap"}. Use real source paths, ranges and IDs; do not copy example values.',
        "Only for a concrete new defect, add the optional native submission using the exact schema in followup-result-schema.json. Copy the question_id, revision_id and assignment_id from followups.json; the sole part_id is assessment, with both outcomes set to findings. Link each defect to a source-confirmed observation for assessment and cite only exact inspected ranges, with at least one finding citation in the issued regions. Put all native inspected_sources within the outer inspected ranges. Use only issued evidence IDs, or empty arrays if none. Otherwise omit submission.",
      ].join("\n"), [
        packet("followup-result-schema.json", "Canonical result schema (open if submitting a new defect or needing exact field definitions)", z.toJSONSchema(PurposeSupportResultSchema), true),
        packet("followups.json", "Reader requests and remaining coverage", { lens_id: lens.id, requests, purpose_tasks: tasks, assignment: binding.assignment }),
        packet("prior-claims.json", "Already reported claims: don't re-nominate them", [
          ...acceptedLeads[i]!.answer.findings,
          ...(challengeSubmissions[challenges.findIndex(item => item.lens.id === lens.id)]?.answer.findings ?? []),
        ].map(
          ({ finding_id, claim, consequence }) => ({ finding_id, claim, consequence }))),
      ], "followup:" + lens.id, true);
    return [{ binding, spec, tasks }];
  });
  const supportResults = await Promise.all(support.map(({ spec, binding, tasks }) => read(spec, PurposeSupportResultSchema, result => {
    acceptPurposeSupport(binding, result, sources, acceptedAt);
    validatePurposeTraces(tasks, result.purpose_traces ?? [], result.inspected);
  })));
  const outstanding = support.flatMap(({ spec }, i) => supportResults[i] ? [] : [spec]);
  if (outstanding.length) return emit("inspect named remaining gaps", outstanding);
  const candidateReviews = [
    ...support.flatMap(({ binding, spec }, i) => supportResults[i]!.submission
      ? [{ binding, submission: supportResults[i]!.submission!, origin: "followup" as const, sourceSpec: spec }] : []),
    ...challenges.flatMap(({ binding, lane }, i) => challengeSubmissions[i]
      ? [{ binding, submission: challengeSubmissions[i]!, origin: "challenge" as const, sourceSpec: lane }] : []),
  ];
  const supportCandidates = candidateReviews.map(({ binding, submission, origin, sourceSpec }) => {
    registerAnswer(submission.submission_id, sourceSpec);
    const claims = submission.answer.findings.map(({ finding_id, claim, consequence, source_refs }) =>
      ({ lens_id: binding.lensId, finding_id, claim, consequence, source_refs }));
    const spec = lane("claim_verifier", submission, "Verify specific claims: " + binding.lensId,
      [
        "Independently verify only the attached claims against the frozen source. Treat each claim as a hypothesis, not a conclusion. Re-derive the behavior from source instead of checking only that the cited code exists.",
        "Check the exact premise: trace one concrete representative case through the decisive conditions and operations using static source inspection. Resolve the actual values and branch taken; do not assume them from the claim. Read beyond the original citation when a caller, guard, configuration, or other branch can change the outcome. Check the strongest plausible alternative that would defeat the claim. Do not probe live targets or develop or reproduce exploits.",
        "In reason, state the case and observed result, then explain whether it establishes both the claimed behavior and consequence, or what contradicts them. Confirm only if both are supported; reject a claim contradicted by source; mark unresolved and name the missing premise when the evidence is insufficient. Do not replace the claim with a nearby one or look for new findings.",
        "Return exactly one decision per issued claim_id (the candidate's finding_id). For confirmation, independently inspect and cite at least one original anchor in full. For rejection, cite the decisive inspected code that refutes the exact premise, even when it is a narrower region or a different caller. Explain how it connects to the original claim.",
      ].join("\n"),
      PurposeSupportVerificationSchema, [packet("followup-claims.json", "Claims requiring independent verification", claims)],
      "verify:" + binding.question.question_id);
    return { binding, submission, spec, origin };
  });
  const followupHolds: ReviewFindingHold[][] = [];
  const supportVerification = await Promise.all(supportCandidates.map(({ spec, submission }, i) =>
    read(spec, PurposeSupportVerificationSchema, verdict => {
      followupHolds[i] = verifyPurposeSupport(submission, verdict, sources);
    })));
  const unverified = supportCandidates.flatMap(({ spec }, i) => supportVerification[i] ? [] : [spec]);
  if (unverified.length) return emit("verify discoveries from targeted follow-up", unverified);
  const extraInspections = [...challengesRead, ...supportResults, ...supportVerification];
  const inspected = measurePurposeCoverage(sources, [...claimed, ...supportResults.map((result, i) => ({
    owner: "followup:" + i, regions: result!.inspected,
  })), ...supportVerification.map((result, i) => ({ owner: "followup-verifier:" + i, regions: result!.inspected }))]);
  const traceCoverage = purposeTraceCoverage(obligations, [...leadTraces, ...support.map(({ binding }, i) => ({
    reviewer: "follow-up:" + binding.lensId, traces: supportResults[i]!.purpose_traces ?? [],
  }))]);
  const results = { leads: leadResults,
    challenges: plan.lenses.map(lens => challengeByLens.get(lens.id)?.result ?? null),
    challenge_policy: challengePolicy, followups: supportResults, purpose_trace_coverage: traceCoverage,
    followup_verification: supportCandidates.map(({ binding, submission, origin }, i) => ({
      lens_id: binding.lensId, submission_id: submission.submission_id, origin, result: supportVerification[i],
    })),
    peer: peerResult, inspection: inspected };
  const submissionPath = (spec: FanoutLaneSpec) => laneSubmissionPath(artifactsDir, spec.id);
  const compact = buildPurposeSynthesisIndex({ snapshot, goal: map.goal, coverage: inspected,
    peer: { comparison: peerResult!.comparison, path: submissionPath(peer) },
    lenses: plan.lenses.map((lens, i) => {
      const followupIndex = support.findIndex(item => item.binding.lensId === lens.id);
      const verificationIndex = supportCandidates.findIndex(item => item.binding.lensId === lens.id && item.origin === "followup");
      const challengedCandidate = supportCandidates.findIndex(item => item.binding.lensId === lens.id && item.origin === "challenge");
      const response = supportResults[followupIndex];
      const challenge = challengeByLens.get(lens.id);
      return {
        id: lens.id, purpose: lens.purpose, distinct_contribution: lens.distinct_contribution,
        submission: acceptedLeads[i]!, leadPath: submissionPath(leads[i]!),
        ...(challenge ? { challenge: { path: submissionPath(challenge.lane), disputed_claims: challenge.result.disputed_claims } } : {}),
        ...(response ? { followup: { path: submissionPath(support[followupIndex]!.spec), unresolved: response.unresolved,
          ...(response.submission ? { submission: response.submission } : {}) } } : {}),
        ...(verificationIndex >= 0 ? { verification: { path: submissionPath(supportCandidates[verificationIndex]!.spec),
          decisions: supportVerification[verificationIndex]!.decisions } } : {}),
        ...(challengedCandidate >= 0 ? { challengeCandidate: { submission: supportCandidates[challengedCandidate]!.submission,
          verification: { path: submissionPath(supportCandidates[challengedCandidate]!.spec),
            decisions: supportVerification[challengedCandidate]!.decisions } } } : {}),
      };
    }),
  });
  const submissions = [...acceptedLeads.map(lead => lead!), ...supportCandidates.map(item => item.submission)];
  const issuedDisputes = challengesRead.flatMap((result, i) => result!.disputed_claims.map(finding_id =>
    ({ answer_id: acceptedLeads[challenges[i]!.leadIndex]!.submission_id, finding_id })));
  const receipts: SynthesisCheckReceipt[] = [];
  const priorDecisions: Array<z.infer<typeof PurposeSynthesisSchema>> = [];
  const checksPaths: string[] = [];
  const synthesisRevisions: string[] = [];
  let final: z.infer<typeof PurposeSynthesisSchema>;
  let projected: { findings: ReturnType<typeof buildPurposeReport>; inspection: typeof inspected } | undefined;
  const validate = async (decision: z.infer<typeof PurposeSynthesisSchema>) => {
    const projection = validatePurposeSynthesis({ decision, submissions, issuedDisputes, leadAnswerIds: acceptedLeads.map(lead => lead!.submission_id),
      followupHolds: followupHolds.flat(), receipts, sources });
    if (decision.checks.length) return;
    const checked = receipts.flatMap(receipt => receipt.answer.inspected);
    const inspection = measurePurposeCoverage(sources, [...claimed,
      ...extraInspections.map((result, i) => ({ owner: "support:" + i, regions: result!.inspected })),
      { owner: "synthesis-checks", regions: checked }]);
    const findings = buildPurposeReport({
      bindings: [...bindings, ...supportCandidates.map(item => item.binding)], submissions, ...projection,
      auditRead: await readAuditReadState(sourceRoot, null, { excludePaths: await readRunSnapshotLinks(artifactsDir) }),
      analyzerCoverageGaps: await readAnalyzerCoverageGaps(artifactsDir, bundle),
      coverageGapPaths: inspection.uncovered.map(region => region.path),
      otherInspectionRegions: [...extraInspections.flatMap(result => result!.inspected), ...checked], acceptedAt,
    });
    projected = { findings, inspection };
  };
  for (;;) {
    const synthesis: FanoutLaneSpec = {
      ...lane("synthesis", { snapshot, results: purposeDigest(results), priorDecisions, receipts }, "Independent audit synthesis",
        "Return one decision record, not a report draft. Read the compact index first. Open the original bound reviews and frozen code on demand. Use exact (answer_id, finding_id) references. Include each issued dispute exactly once or request an independent check before deciding. If you find a concrete flaw in an undisputed lead defect, request a check with kind claim_challenge and that one claim as the member. Do not hold the claim on your own. Once the receipt returns, cite its exact check ID and follow the independent claim_disposition: reject means rejected, retain means confirmed (keep the original classification), unresolved stays unresolved. Do not infer a claim disposition from the wording or outcome of the auxiliary check question. For a decisive disposition, cite both the relevant original claim evidence and the independent evidence. Confirmed claims carry forward automatically unless held or merged with provenance. Do not discard distinct defects because they share a cause. The report is rendered from accepted decisions.",
        PurposeSynthesisSchema, [
          packet("synthesis-index.json", "Claims, disputes, coverage, and original evidence paths", { ...compact.index, issuedDisputes, purpose_trace_coverage: traceCoverage }),
          ...(receipts.length ? [packet("synthesis-checks.json", "Prior proposal and exact independent checks", { previous: priorDecisions.at(-1), receipts })] : []),
        ]),
      optionalContextPaths: [...compact.optionalContextPaths, ...checksPaths],
    };
    const decision = await read(synthesis, PurposeSynthesisSchema, validate);
    if (!decision) return emit("synthesize findings and resolve evidence-backed relationships", [synthesis]);
    synthesisRevisions.push(synthesis.semanticInputRevision!);
    if (!decision.checks.length) {
      final = decision;
      break;
    }
    const specs = decision.checks.map(request => {
      const boundClaims = request.members.map(({ answer_id, finding_id }) => ({ answer_id,
        finding: submissions.find(answer => answer.submission_id === answer_id)!.answer.findings.find(finding => finding.finding_id === finding_id)!,
      }));
      return { id: synthesisCheckId(request), request,
        spec: { ...lane("synthesis_check", { request, boundClaims }, "Independent synthesis check",
          "Answer only the issued source question. Cite what the frozen code establishes or refutes and what you actually inspected. Do not group findings, perform live probes, or expand the audit." +
          (request.kind === "claim_challenge" ? " Independently decide the exact original claim and its consequence using original-claim.json. Answer the auxiliary source question in outcome, then separately set claim_disposition: retain if the original claim and consequence stand, reject only if contradicted by inspected source, unresolved when material evidence is missing. An inconclusive outcome requires unresolved. Do not infer the disposition from yes/no or established/refuted on the auxiliary question." : " Omit claim_disposition for this ordinary check."),
          PurposeSynthesisCheckSchema, [packet("check.json", "Exact decision-changing question and source regions", request),
            ...(request.kind === "claim_challenge" ? [packet("original-claim.json", "Exact original claim, consequence, and citations", boundClaims)] : []),
          ]), optionalContextPaths: compact.optionalContextPaths },
      };
    });
    const responses = await Promise.all(specs.map(({ spec, request }) => read(spec, PurposeSynthesisCheckSchema,
      answer => validatePurposeSynthesisCheck(answer, request, sources))));
    const pendingChecks = specs.flatMap(({ spec }, i) => responses[i] ? [] : [spec]);
    if (pendingChecks.length) return emit("verify unresolved synthesis connections", pendingChecks);
    receipts.push(...specs.map(({ id, request }, i) => ({ id, request, answer: responses[i]! })));
    checksPaths.push(...specs.map(({ spec }) => submissionPath(spec)));
    priorDecisions.push(decision);
  }
  if (!projected) throw new Error("Missing accepted purpose synthesis projection.");
  const { findings, inspection: finalInspection } = projected;
  const report = auditReportPath(artifactsDir);
  const findingsPath = auditFindingsPath(artifactsDir);
  const traceLines = (kind: "flow" | "module", label: string) => {
    const items = traceCoverage.filter(row => row.kind === kind);
    const gaps = items.filter(row => !row.checked_by.length);
    return [label + ": " + (items.length - gaps.length) + "/" + items.length + " checked.",
      ...gaps.map(row => "- Unresolved " + row.id + ": " + (row.mapping_limit ? "Mapper could not link an end-to-end path: " + row.mapping_limit : row.unresolved.map(item => item.reason).join("; ") || "No complete source trace submitted.")), ""];
  };
  const customResults = leadResults.flatMap((lead, i) => (lead!.custom_question_results ?? []).map(row =>
    "- " + canonicalPurposeLensId(plan.lenses[i]!.id) + " / " + row.question_key + " / " + row.part_id +
    " (" + row.status + "): " + row.outcome + (row.source_refs.length ? " [" + row.source_refs.map(ref =>
      ref.path + ":" + ref.start_line + "-" + ref.end_line).join(", ") + "]" : "")));
  const markdown = ["# Purpose audit", "",
    "Source coverage: " + finalInspection.covered_lines + "/" + finalInspection.total_lines + " inspected lines (" +
      finalInspection.covered_bytes + "/" + finalInspection.total_bytes + " normalized UTF-8 bytes).", "",
    "Challenge policy: " + challengeMode + " (" + planChallenges.filter(item => item.selected).length +
      " plan review(s), " + challenges.length + "/" + plan.lenses.length + " lens reviews challenged).", "",
    ...traceLines("flow", "Critical flow coverage"),
    ...traceLines("module", "Off-flow purpose coverage"),
    ...(customResults.length ? ["## Confirmed custom review questions", "", ...customResults, ""] : []),
    ...(map.evidence_limits?.length ? ["## Map evidence limits", "", ...map.evidence_limits.map(note => "- " + note), ""] : []),
    renderPurposeSynthesis(final, findings, peerResult!.comparison, receipts),
  ].join("\n");
  const promoted = promotedAuditReportPath(artifactsDir);
  // Report and map custody both precede the native terminal cleanup/rollover.
  const mapText = purposeMermaid(map);
  const mapPath = join(dirname(promoted), "audit-purpose-" + hashContent(mapText, { length: 16 }) + ".mmd");
  const reviewArchive = { snapshot, map, plan, ...results, synthesis: {
    decision: final, priorDecisions, receipts, input_revisions: synthesisRevisions,
  }, final_inspection: finalInspection };
  const reviewPath = join(dirname(promoted), "audit-purpose-" + purposeDigest(reviewArchive).slice(0, 16) + ".json");
  await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
    await assertOwnership();
    await writeTextFile(report, markdown);
    await writeJsonFile(findingsPath, findings);
    await writeJsonFile(join(artifactsDir, "purpose-completion.json"), {
      version: 1, snapshot, markdown_hash: hashContent(markdown), findings_hash: hashContent(await readFile(findingsPath)),
    });
    await assertOwnership();
    await writeTextFile(mapPath, mapText);
    await writeJsonFile(reviewPath, reviewArchive);
    if (await promoteCompletedReport(root, artifactsDir, assertOwnership) !== promoted) {
      throw new Error("Could not verify native purpose report publication; working artifacts were kept.");
    }
  });
  return {
    repoRoot: root, artifactsDir, runId: null, stepKind: "purpose_review", status: "complete",
    prompt: "Present the purpose audit report at " + toPromptPathToken(promoted) + " and state its remaining coverage limits. Do not mark unreviewed source as covered.",
    stopCondition: "Present the report and stop.", allowedCommands: [],
    artifactPaths: { report: promoted, findings: promotedAuditFindingsPath(artifactsDir), map: mapPath, purpose_archive: reviewPath },
    access: { read_paths: [promoted, promotedAuditFindingsPath(artifactsDir), mapPath], write_paths: [] },
  };
}
