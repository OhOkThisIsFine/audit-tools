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
  inspectPurposeMap, inspectPurposePlan, purposeDigest, purposeMermaid,
} from "../orchestrator/purposePlanning.js";
import { acceptPurposeSubmission, buildPurposeReport, makePurposeReportBinding, purposeSubmissionJsonSchema } from "../orchestrator/purposeReport.js";
import { purposeRoleGuidance } from "../orchestrator/purposeRoleGuidance.js";
import { measurePurposeCoverage, type SourceInventory } from "../orchestrator/purposeCoverage.js";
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
const SupportSchema = z.strictObject({ question: nonblank, why: nonblank, regions: z.array(ref) });
const LeadSchema = z.strictObject({
  narrative: nonblank,
  support_requests: z.array(SupportSchema),
  submission: z.unknown(),
});
const ChallengerSchema = z.strictObject({
  narrative: nonblank, inspected: z.array(ref), followups: z.array(SupportSchema),
  disputed_claims: z.array(nonblank),
});
const SupportResultSchema = z.strictObject({ narrative: nonblank, inspected: z.array(ref), unresolved: z.array(nonblank) });
const PeerSchema = z.strictObject({ comparison: nonblank });
const SynthesisSchema = z.strictObject({
  narrative: nonblank,
  unresolved_lens_ids: z.array(z.string()),
  resolved_disputes: z.array(z.strictObject({ lens_id: z.string(), claim_id: nonblank, evidence: nonblank })),
  unresolved: z.array(nonblank),
});
const json = (data: unknown) => JSON.stringify(data, null, 2);
const packet = (filename: string, label: string, data: unknown) => ({ filename, label, text: json(data) });
const schemaInstructions = (schema: z.ZodType) => "\n\nReturn a JSON result matching this schema:\n\n```json\n" +
  json(z.toJSONSchema(schema)) + "\n```";

export async function preparePurposeAuditStep(opts: {
  root: string; sourceRoot: string; artifactsDir: string; bundle: ArtifactBundle; since?: string;
}): Promise<Step> {
  const { root, sourceRoot, artifactsDir, bundle, since } = opts;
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
  const base = purposeDigest({
    snapshot, scope, intent: bundle.intent_checkpoint,
    evidence: bundle.external_analyzer_results, acquisition: bundle.external_analyzer_acquisition, graph: bundle.graph_bundle,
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

  function lane(role: Role, input: unknown, label: string, body: string, schema: z.ZodType, context: FanoutLaneSpec["generatedContext"] = [], key = "", withEvidence = false): FanoutLaneSpec {
    const promptText = purposeRoleGuidance[role] + "\n\n" + body + schemaInstructions(schema);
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
  const read = async <T>(spec: FanoutLaneSpec, schema: z.ZodType<T>): Promise<T | undefined> => {
    const path = laneSubmissionPath(artifactsDir, spec.id);
    try {
      if (await readOptionalJsonFile(path) === undefined) return undefined;
      return schema.parse(await readAuditReviewSubmission(path, artifactsDir, spec.id, spec.semanticInputRevision));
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
    "Use the frozen inventory as the scope authority. Regions are inclusive, 1-based line ranges with repo-relative paths. Gaps in the map will remain in scope.", PurposeMapSchema, [index], "", true);
  const map = await read(mapper, PurposeMapSchema);
  if (!map) return emit("map business purpose", [mapper]);
  const mapping = inspectPurposeMap(map, sources);
  const purposeDir = join(artifactsDir, "purpose-review");
  await writeTextFile(join(purposeDir, "purpose-map.mmd"), purposeMermaid(map));
  await writeJsonFile(join(purposeDir, "purpose-map.json"), map);
  const mapAsset = packet("purpose-map.json", "Purpose map and unmapped regions (still in scope)", { map, unmapped: mapping.uncovered });

  const designer = lane("lens_designer", map, "Lens designer",
    "Examples only: correctness, reliability, security posture, performance, operability, testing, maintainability. Honor explicitly requested lenses and scope. primary_regions give exclusive ownership; inspect_regions add cross-boundary evidence and can overlap. Author the exact semantic prompt for each lead.", PurposePlanSchema, [index, mapAsset], "", true);
  let plan = await read(designer, PurposePlanSchema);
  if (!plan) return emit("design lenses and write exact prompts", [designer]);

  // Each distinct proposal has a fresh independent challenge. A rejected plan
  // can only advance by addressing the objections in a changed proposal.
  const seen = new Set<string>();
  let sizing;
  for (;;) {
    sizing = inspectPurposePlan(plan, map, sources);
    if (seen.has(sizing.plan_digest)) throw new Error("Lens-plan revision repeated a challenged proposal without changing it.");
    seen.add(sizing.plan_digest);
    const proposal = packet("lens-plan.json", "Exact authored prompts, coverage and workload", { plan, ...sizing });
    const challenger = lane("plan_challenger", plan, "Independent lens-plan challenger",
      "Read the exact authored prompts in the plan. Return the supplied plan_digest. A plan with any unowned or multiply-owned primary region cannot be accepted.", PurposePlanChallengeSchema, [index, mapAsset, proposal], "", true);
    const verdict = await read(challenger, PurposePlanChallengeSchema);
    if (!verdict) return emit("challenge lens selection, prompts and coverage", [challenger]);
    if (verdict.plan_digest !== sizing.plan_digest) throw new Error("Lens-plan verdict refers to different prompt bytes.");
    const misses = sizing.ownership.uncovered.length;
    const conflicts = sizing.ownership.multiply_owned.length;
    if (verdict.verdict === "accept" && !misses && !conflicts) break;
    const revision = lane("lens_designer", { plan, verdict }, "Lens-plan revision",
      "Revise the complete proposal. Address the independent critique and all mechanical ownership gaps. Do not resubmit the same plan.", PurposePlanSchema,
      [index, mapAsset, proposal, packet("plan-critique.json", "Independent challenge", verdict)], "revision", true);
    const revised = await read(revision, PurposePlanSchema);
    if (!revised) return emit("revise the lens plan", [revision]);
    plan = revised;
  }

  const planAsset = packet("accepted-lens-plan.json", "Accepted scope, lenses, and exact authored prompts", { plan, ...sizing });
  const bindings = plan.lenses.map(lens => makePurposeReportBinding({ snapshotId: snapshot, lens, sources }));
  const leads = plan.lenses.map((lens, index) => {
    const slice = { goal: map.goal, nodes: map.nodes.filter(node => lens.nodes.includes(node.id)),
      edges: map.edges.filter(edge => lens.nodes.includes(edge.from) || lens.nodes.includes(edge.to)) };
    return lane("lead", lens, "Lens lead: " + lens.id,
      "Apply the approved assignment below verbatim. List fully inspected regions separately from support requests.\n\n# Approved assignment\n\n" + lens.prompt,
      LeadSchema, [
        packet("lens-scope.json", "Lens assignment and purpose map slice", { ...lens, prompt: undefined, map: slice }),
        packet("finding-contract.json", "Native finding schema and binding. Use assessment as the part ID. Copy issued schema_version, snapshot_id, question_id, revision_id and assignment_id. Use stable unique submission IDs; confirmed claims require source-confirmed observations with precise frozen code refs.", {
          question: bindings[index]!.question, assignment_id: bindings[index]!.assignment.assignment_id,
          submission_schema: purposeSubmissionJsonSchema(),
        }),
      ], lens.id, true);
  });
  const peer = lane("peer", map, "Independent peer comparison",
    "Return a cited comparison with specific costs, benefits, and limits. This work runs alongside lens review and does not substitute for source coverage.", PeerSchema, [mapAsset]);
  const [leadResults, peerResult] = await Promise.all([
    Promise.all(leads.map(spec => read(spec, LeadSchema))), read(peer, PeerSchema),
  ]);
  const acceptedAt = new Date().toISOString();
  const acceptedLeads = leadResults.map((lead, i) => {
    if (!lead) return undefined;
    const outcome = acceptPurposeSubmission(bindings[i]!, lead.submission, acceptedAt);
    if (outcome.kind !== "accepted") throw new Error("Lens " + plan.lenses[i]!.id + ": native answer was not accepted.");
    return outcome.record.submission;
  });
  const challenges = plan.lenses.flatMap((lens, index) => {
    const lead = leadResults[index];
    return lead ? [{ lens, lane: lane("lens_challenger", { lens, lead }, "Independent lens challenge: " + lens.id,
      "Review the lead response using the approved prompt and frozen evidence. Inspect material paths yourself, check support requests, and preserve unresolved disputes.",
      ChallengerSchema, [packet("lead-review.json", "Approved prompt and lead output", { lens, lead })], lens.id, true) }] : [];
  });
  const challengesRead = await Promise.all(challenges.map(item => read(item.lane, ChallengerSchema)));
  const pending = [...leads.filter((_, index) => !leadResults[index]),
    ...challenges.filter((_, index) => !challengesRead[index]).map(item => item.lane),
    ...(!peerResult ? [peer] : [])];
  if (pending.length) return emit("review lenses, challenge completed leads, and compare peers", pending,
    sizing.leads.map(lead => lead.id + ": " + lead.authored_prompt_bytes + " authored prompt bytes; " + lead.expected_source_bytes + " unique assigned source bytes."));
  const claimed = plan.lenses.flatMap((lens, i) => [{
    owner: lens.id, regions: acceptedLeads[i]!.inspected_sources.map(source => ({
      path: source.path, start_line: source.start_line!, end_line: source.end_line!,
    })),
  }, { owner: "challenge:" + lens.id, regions: challengesRead[i]!.inspected }]);
  const preliminary = measurePurposeCoverage(sources, claimed);
  const support = plan.lenses.flatMap((lens, i) => {
    const requests = [...leadResults[i]!.support_requests, ...challengesRead[i]!.followups];
    const missed = lens.primary_regions.flatMap(owned => preliminary.uncovered.filter(region =>
      region.path === owned.path && region.start_line <= owned.end_line && region.end_line >= owned.start_line
    ).map(region => ({ path: owned.path, start_line: Math.max(owned.start_line, region.start_line),
      end_line: Math.min(owned.end_line, region.end_line) })));
    if (missed.length) requests.push({ question: "Inspect the unreviewed part of this lens's primary scope.",
      why: "The lead and challenge did not report inspecting these code regions.", regions: missed });
    if (!requests.length) return [];
    measurePurposeCoverage(sources, [{ owner: lens.id, regions: requests.flatMap(request => request.regions) }]);
    return [lane("lens_challenger", { lens, requests }, "Targeted follow-up: " + lens.id,
      "Answer only the attached specific follow-up questions and coverage gaps. Return code citations in the narrative, inspected regions, and anything still unresolved. Do not retry the entire review.",
      SupportResultSchema,
      [packet("followups.json", "Reader requests and remaining coverage", requests)], "followup:" + lens.id, true)];
  });
  const supportResults = await Promise.all(support.map(spec => read(spec, SupportResultSchema)));
  const outstanding = support.filter((_, i) => !supportResults[i]);
  if (outstanding.length) return emit("inspect named remaining gaps", outstanding);
  const inspected = measurePurposeCoverage(sources, [...claimed, ...supportResults.map((result, i) => ({
    owner: "followup:" + i, regions: result!.inspected,
  }))]);
  const results = { leads: leadResults, challenges: challengesRead, followups: supportResults, peer: peerResult, inspection: inspected };
  const synthesis = lane("synthesis", { plan, results }, "Independent audit synthesis",
    "Write the report narrative including confirmed defects, design suggestions, open questions and real coverage. Name unresolved_lens_ids when findings from those leads are unsafe to treat as confirmed or their required review is incomplete. Do not invent confirmations. Mark unresolved regions explicitly.",
    SynthesisSchema, [mapAsset, planAsset, packet("review-results.json", "Lead, independent challenge, peer review, and measured inspection gaps", results)]);
  const final = await read(synthesis, SynthesisSchema);
  if (!final) return emit("synthesize findings and inspect outstanding coverage", [synthesis]);

  if (final.unresolved_lens_ids.some(id => !plan.lenses.some(lens => lens.id === id))) {
    throw new Error("Synthesis names an unknown lens ID.");
  }
  const heldLenses = new Set(final.unresolved_lens_ids);
  for (const [i, lens] of plan.lenses.entries()) {
    const nativeClaims = new Set(acceptedLeads[i]!.answer.findings.map(finding => finding.finding_id));
    for (const claim of challengesRead[i]!.disputed_claims) {
      if (!nativeClaims.has(claim)) throw new Error("Lens challenger named an unknown claim: " + lens.id + "/" + claim);
      if (!final.resolved_disputes.some(item => item.lens_id === lens.id && item.claim_id === claim)) {
        heldLenses.add(lens.id);
      }
    }
  }
  const report = auditReportPath(artifactsDir);
  const findingsPath = auditFindingsPath(artifactsDir);
  const findings = buildPurposeReport({
    bindings, submissions: leadResults.map(lead => lead!.submission),
    auditRead: await readAuditReadState(sourceRoot, null, { excludePaths: await readRunSnapshotLinks(artifactsDir) }),
    analyzerCoverageGaps: await readAnalyzerCoverageGaps(artifactsDir, bundle),
    coverageGapPaths: inspected.uncovered.map(region => region.path),
    otherInspectionRegions: [...challengesRead, ...supportResults].flatMap(result => result!.inspected),
    unresolvedLensIds: [...heldLenses], acceptedAt,
  });
  const markdown = ["# Purpose audit", "",
    "Source coverage: " + inspected.covered_lines + "/" + inspected.total_lines + " inspected lines (" +
      inspected.covered_bytes + "/" + inspected.total_bytes + " normalized UTF-8 bytes).", "",
    ...(heldLenses.size ? ["Findings held for unresolved challenge: " + [...heldLenses].join(", ") + ".", ""] : []),
    final.narrative, "", ...final.unresolved.map(item => "- " + item), "",
  ].join("\n");
  const promoted = promotedAuditReportPath(artifactsDir);
  // Report and map custody both precede the native terminal cleanup/rollover.
  const mapText = purposeMermaid(map);
  const mapPath = join(dirname(promoted), "audit-purpose-" + hashContent(mapText, { length: 16 }) + ".mmd");
  const reviewArchive = { snapshot, map, plan, ...results, ...final, held_lenses: [...heldLenses] };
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
