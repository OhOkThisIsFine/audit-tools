// sites-pinned: tests/purpose-handoff-entry.test.mjs
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { renderFanoutExecutionLines, toPromptPathToken, readAuditReadState, auditFindingsPath, auditReportPath, promotedAuditFindingsPath, promotedAuditReportPath } from "audit-tools/shared";
import { writeTextFile, writeJsonFile, readOptionalJsonFile, errorMessage } from "../../shared/io/json.js";
import { resolveContainedPath } from "../../shared/submission/submissionIdentity.js";
import { hashContent } from "../../shared/hash.js";
import { ARTIFACT_DEFINITIONS, type ArtifactBundle } from "../io/artifacts.js";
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
import { resolvePurposeReviewRequirements, type PurposeChallengeMode } from "../orchestrator/purposeChallengePolicy.js";
import {
  PurposeSynthesisSchema, PurposeSynthesisCheckSchema, projectIndependentClaimCheck, synthesisCheckId, validatePurposeSynthesis,
  validatePurposeSynthesisCheck, renderPurposeSynthesis, type SynthesisCheckReceipt,
} from "../orchestrator/purposeSynthesis.js";
import { measurePurposeCoverage, repeatedOwnerBytes, type SourceInventory, type SourceRegion } from "../orchestrator/purposeCoverage.js";
import { addsResidualInspection, assignResidualPurposeCoverage, coverageBlockerText, PurposeCoverageBlockerSchema, residualPurposeCoverage, sourceRegionLabel,
  type ResidualAssignment, type ScopeCoverageBlock } from "../orchestrator/purposeResidualCoverage.js";
import { applyPurposeMapRepairs, nearestPurposeLens, purposeObligations, purposeTraceCoverage, PurposeMapRepairSchema, PurposeTraceSchema,
  splitPurposePaths, validatePurposeTraces, type PurposeObligation } from "../orchestrator/purposeFlowCoverage.js";
import { materializeFanoutLanes, type FanoutLaneSpec } from "./fanoutLanes.js";
import { AUDIT_GATE_SUBMISSION_SCOPE, laneSubmissionPath } from "./laneSubmissions.js";
import { decodeAuditReviewSubmission, readAuditReviewSubmission, ReviewUnavailableError } from "./reviewSubmission.js";
import { readAuditReviewBinding } from "./auditReviewBindings.js";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import { promoteCompletedReport } from "./nextStepHelpers.js";
import { renderAuditCommand } from "./prompts.js";
import { invalidPurposeSeal, readPurposeSeal, purposeSealPath } from "./reopenPurposeLaneCommand.js";
import { SEMANTIC_REVIEW_DEMAND } from "../../shared/types/stepContract.js";
import { readRunSnapshotLinks } from "../io/runSnapshot.js";
import { writePurposePartial } from "../io/purposePartialPublication.js";
import { readAnalyzerCoverageGaps } from "../orchestrator/analyzerCalibration.js";
import type { writeCurrentStep } from "./steps.js";

type Step = Parameters<typeof writeCurrentStep>[0];
type Role = keyof typeof purposeRoleGuidance;
const ref = z.strictObject({ path: z.string(), start_line: z.number().int().positive(), end_line: z.number().int().positive() });
const nonblank = z.string().trim().min(1);
const exactId = z.string().min(1);
const independentBehaviorId = "audit-wide-behavior";
const LegacySupportSchema = z.strictObject({ question: nonblank, why: nonblank, regions: z.array(ref) });
const SupportSchema = LegacySupportSchema.extend({
  action: z.enum(["continue_owner", "fresh_discovery", "challenge", "inaccessible"]).optional(),
});
const LeadSchema = z.strictObject({
  narrative: nonblank,
  support_requests: z.array(SupportSchema),
  purpose_traces: z.array(PurposeTraceSchema).optional(),
  custom_question_results: PurposeCustomQuestionResultsSchema.optional(),
  submission: z.unknown(),
});
const LegacyLeadSchema = LeadSchema.extend({ support_requests: z.array(LegacySupportSchema) });
const LegacyPlanSchema = PurposePlanSchema.omit({blocking_boundary: true});
const LegacySynthesisCheckSchema = PurposeSynthesisCheckSchema.omit({narrowing: true}).extend({
  claim_disposition: z.enum(["retain", "reject", "unresolved"]).optional()
    .describe("Required for claim_challenge only. Judge the original claim and consequence, not the polarity of the source question."),
});
const ChallengerSchema = z.strictObject({
  narrative: nonblank, inspected: z.array(ref), followups: z.array(SupportSchema),
  disputed_claims: z.array(exactId), submission: z.unknown().optional(),
});
const PeerSchema = z.strictObject({ comparison: nonblank });
const CoverageResultSchema = PurposeSupportResultSchema.extend({ blocker: PurposeCoverageBlockerSchema.optional() });
const json = (data: unknown) => JSON.stringify(data, null, 2);
const packet = (filename: string, label: string, data: unknown, optional = false) => ({ filename, label, text: json(data), optional });
const schemaInstructions = (schema: z.ZodType) => "\n\nReturn a JSON result matching this schema:\n\n```json\n" +
  json(z.toJSONSchema(schema)) + "\n```";
const traceInstructions = "Use exact task and node IDs. Each checked trace needs an inspected [node ID, path, start line, end line] anchor overlapping each node's issued source regions. For a checked flow, include path_receipts: one [path index, observed path outcome, [[edge index, path, start line, end line], ...]] per issued path, with an inspected anchor overlapping a mapped endpoint at each transition. Both indices are zero-based into the supplied paths and their consecutive edges. Mark partial or unanchored work unresolved; never guess an unmapped path.";

export async function preparePurposeAuditStep(opts: {
  root: string; sourceRoot: string; artifactsDir: string; bundle: ArtifactBundle; since?: string;
  challengeMode?: PurposeChallengeMode;
  pause?: boolean;
  retryCoverage?: boolean;
  retrySynthesis?: boolean;
  historicalCharter?: { path: string; digest: string };
}): Promise<Step> {
  const { root, sourceRoot, artifactsDir, bundle, since } = opts;
  const promises = resolvePurposeReviewRequirements(bundle.intent_checkpoint, opts.challengeMode);
  const challengeMode = promises.mode;
  const challengeOptional = promises.optionalChallenge;
  const scope = await resolveAuditScope({ root: sourceRoot, since, bundle });
  const admitted = reviewSourceScope(bundle, scope);
  const paths = admitted.includedSourcePaths;
  if (paths.length !== admitted.allowedSourcePaths.length) {
    throw new Error("Purpose review cannot proceed: admitted scope has files without fingerprints.");
  }
  const sources: SourceInventory = Object.create(null);
  const inventory = [];
  const sourceLimits: string[] = [];
  for (const path of paths) {
    const bytes = await readFile(resolveContainedPath(sourceRoot, join(sourceRoot, path), "frozen source reference"));
    const file = admitted.files.get(path);
    let rendered: string;
    try {
      rendered = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n/g, "\n");
    } catch (error) {
      if (file?.hash !== hashContent(bytes)) throw new Error("Frozen purpose-review source changed: " + path, { cause: error });
      sourceLimits.push("Cannot inspect " + path + " using UTF-8 source coordinates; a lossless decoder or explicit scope change is required.");
      inventory.push({ path, fingerprint: hashContent(bytes), lines: 0, bytes: bytes.length, unavailable: "not valid UTF-8" });
      continue;
    }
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
  const evidence = ["external_analyzer_results", "external_analyzer_acquisition", "graph_bundle"] as const;
  const evidencePaths = evidence.filter(key => bundle[key] !== undefined)
    .map(key => join(artifactsDir, ARTIFACT_DEFINITIONS[key].fileName));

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
      if (error instanceof ReviewUnavailableError) {
        unavailableLanes.add(spec.id);
        return undefined;
      }
      throw new Error("Purpose review: repair the result at " + path + " before continuing. " + errorMessage(error), { cause: error });
    }
  };
  const unavailableLanes = new Set<string>();
  async function readSealed<T>(spec: FanoutLaneSpec, schema: z.ZodType<T>, validate: (result: T) => void): Promise<T | undefined> {
    const incoming = laneSubmissionPath(artifactsDir, spec.id);
    const sealed = purposeSealPath(artifactsDir, spec.id);
    return withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
      const first = await readPurposeSeal(sealed);
      let result: T;
      let raw: unknown;
      try {
        raw = first ? JSON.parse(first.toString("utf8")) : await readOptionalJsonFile(incoming);
        if (!first && raw === undefined) return undefined;
        const parsed = await decodeAuditReviewSubmission(artifactsDir, spec.id, raw, spec.semanticInputRevision);
        if (!parsed.ok) throw new Error(parsed.issue);
        result = schema.parse(parsed.result);
        validate(result);
      } catch (error) {
        if (first) throw await invalidPurposeSeal({ root, artifactsDir, lane: spec.id, bytes: first, error, assertOwnership });
        if (error instanceof ReviewUnavailableError) {
          unavailableLanes.add(spec.id);
          return undefined;
        }
        throw new Error("Purpose review: repair the result at " + incoming + " before continuing. " + errorMessage(error), { cause: error });
      }
      if (!first) {
        await assertOwnership();
        await writeJsonFile(sealed, raw).catch(error => {
          throw new Error("Purpose review: the result validated, but could not be sealed at " + sealed +
            ". Restore write access to the artifact directory and run next-step again. " + errorMessage(error), { cause: error });
        });
      }
      return result;
    });
  }
  const purposeDir = join(artifactsDir, "purpose-review");
  const continuation = (retryCoverage = false, retrySynthesis = false) => renderAuditCommand(["next-step", "--root", root, "--artifacts-dir", artifactsDir,
    ...(since ? ["--since", since] : []), ...(retryCoverage ? ["--retry-coverage"] : []), ...(retrySynthesis ? ["--retry-synthesis"] : [])]);
  type Binding = ReturnType<typeof makePurposeReportBinding>;
  type Submission = ReturnType<typeof acceptPurposeSubmission>["record"]["submission"];
  let provisionalBindings: Binding[] = [];
  let provisionalSubmissions: Submission[] = [];
  let provisionalHolds: ReviewFindingHold[] = [];
  let provisionalNarrowings: NonNullable<Parameters<typeof buildPurposeReport>[0]["findingNarrowings"]> = [];
  let provisionalConsolidations: Parameters<typeof buildPurposeReport>[0]["consolidations"];
  let provisionalSharedCauseGroups: Parameters<typeof buildPurposeReport>[0]["sharedCauseGroups"];
  let provisionalGaps: string[] = [];
  const pauseReason = "The operator paused this audit.";
  async function writePartial(markdown: string, findings: ReturnType<typeof buildPurposeReport>) {
    return withArtifactTreeHold(artifactsDir, undefined, assertOwnership =>
      writePurposePartial(artifactsDir, markdown, findings, assertOwnership));
  }
  async function emit(stage: string, specs: FanoutLaneSpec[], detail: readonly string[] = []): Promise<Step> {
    if (opts.pause || specs.every(spec => unavailableLanes.has(spec.id))) {
      const reason = opts.pause ? pauseReason : "The required reviewer context is unavailable.";
      const fallback = makePurposeReportBinding({ snapshotId: snapshot, sources, followupKey: "pause",
        lens: { id: "paused-review", purpose: "Resume the frozen audit", distinct_contribution: "Preserve pending evidence",
          prompt: "Resume the frozen audit", nodes: [], primary_regions: [], inspect_regions: [] } });
      const gaps = [...new Set([reason, ...sourceLimits, ...provisionalGaps, ...specs.map(spec => "Pending " + spec.label + " (" + spec.id + ").")])];
      const findings = buildPurposeReport({
        bindings: provisionalBindings.length ? provisionalBindings : [fallback], submissions: provisionalSubmissions,
        findingHolds: provisionalHolds, findingNarrowings: provisionalNarrowings,
        ...(provisionalConsolidations ? { consolidations: provisionalConsolidations } : {}),
        ...(provisionalSharedCauseGroups ? { sharedCauseGroups: provisionalSharedCauseGroups } : {}),
        coverageGapPaths: [], materialGaps: gaps, acceptedAt: new Date().toISOString(),
        auditRead: await readAuditReadState(sourceRoot, null, { excludePaths: await readRunSnapshotLinks(artifactsDir) }),
        analyzerCoverageGaps: await readAnalyzerCoverageGaps(artifactsDir, bundle),
      });
      const markdown = ["# " + basename(root) + " audit", "", "Partial audit. " + reason, "",
        renderPurposeSynthesis({ relationships: [], disputes: [], checks: [], unresolved: [] }, findings, "", []),
        "## Remaining evidence and review", "",
        ...(findings.question_review.analyzer_coverage_gaps ?? []).map(gap => "- " + gap),
        ...gaps.map(gap => "- " + gap), ""].join("\n");
      const files = await writePartial(markdown, findings);
      // Materialize unavailable lanes again to expose their exact response path.
      // Do not issue fresh work when the operator deliberately paused.
      const dispatch = opts.pause ? undefined : await materializeFanoutLanes({
        sourceRoot, artifactsDir, lanes: specs.map(spec => ({ ...spec, retryResult: true })), runId: AUDIT_GATE_SUBMISSION_SCOPE,
      });
      const command = continuation();
      return {
        repoRoot: root, artifactsDir, runId: null, stepKind: "purpose_review", status: "blocked",
        prompt: ["# Partial audit", reason, "Present the provisional findings and remaining obligations at " +
          toPromptPathToken(files.report) + ".", "When work can resume, run:", command,
          ...(dispatch ? renderFanoutExecutionLines({ unavailableReview: "declare", lanes: dispatch.pendingLanes.map(item => ({
            label: item.label, promptPath: item.promptPath, resultPath: item.resultPath,
            demand: item.demand, reviewRequirement: item.reviewRequirement,
          })) }) : []),
        ].join("\n\n"),
        stopCondition: reason, allowedCommands: [command],
        artifactPaths: { ...(dispatch?.artifactPaths ?? {}), ...files },
        access: { read_paths: [...(dispatch?.readPaths ?? []), files.report, files.findings], write_paths: dispatch?.writePaths ?? [] },
        progress: { summary: stage, pending_packets: specs.length },
      };
    }
    const dispatch = await materializeFanoutLanes({
      sourceRoot, artifactsDir, lanes: specs.map(spec => unavailableLanes.has(spec.id) ? { ...spec, retryResult: true } : spec), runId: AUDIT_GATE_SUBMISSION_SCOPE,
    });
    const command = continuation();
    return {
      repoRoot: root, artifactsDir, runId: null, stepKind: "purpose_review", status: specs.every(spec => unavailableLanes.has(spec.id)) ? "blocked" : "ready",
      prompt: ["# Purpose audit: " + stage,
        "Run required independent work in fresh contexts using only its prompt and bound inputs. Pass the prompt and result paths without relaying another review's conclusions. The lead may execute assignments explicitly marked as lead-owned. For a continuation from an original owner, send the prompt back to that owner, using the supplied handoff if the host must recover the context.",
        ...(unavailableLanes.size ? ["Partial: required review is unavailable. Retry the named assignment when an appropriate context exists; no complete report can be published without it."] : []),
        ...detail,
        ...renderFanoutExecutionLines({ unavailableReview: "declare", lanes: dispatch.pendingLanes.map(item => ({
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

  const mapper = lane("mapper", opts.historicalCharter?.digest ?? null, "Purpose mapper",
    "Use the frozen inventory as scope authority. Regions are inclusive, 1-based repo-relative line ranges. In critical_traces, reuse every supplied critical flow ID. For each, give ordered paths along actual chart edges from a start to an observable outcome, including material alternate or early exits. Add an independently justified critical flow only with additional_reason. If an existing flow cannot be linked, use empty paths and explain the missing link in uncertainty. Do not force routine supporting modules into critical flows." +
    (opts.historicalCharter ? " The existing charter is historical input only. Re-establish all claims from frozen source; do not credit its prose as inspection." : ""), PurposeMapSchema,
    [index, packet("critical-flows.json", "Already identified critical flows", critical)], "", true);
  if (opts.historicalCharter) mapper.optionalContextPaths = [opts.historicalCharter.path];
  // Keep existing issued runs on their old graph instead of silently reinterpreting their work.
  const workflowPath = join(artifactsDir, "purpose-review", "workflow.json");
  const workflow = await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
    const prior = await readOptionalJsonFile<{ version: number; strategy: "handoff" | "legacy" }>(workflowPath);
    if (prior !== undefined) {
      if (prior.version !== 1 || (prior.strategy !== "handoff" && prior.strategy !== "legacy")) {
        throw new Error("Unknown purpose workflow checkpoint; preserve the run and restore its workflow record before continuing.");
      }
      return prior.strategy;
    }
    const strategy = await readAuditReviewBinding(artifactsDir, mapper.id) ? "legacy" : "handoff";
    await assertOwnership();
    await writeJsonFile(workflowPath, { version: 1, strategy });
    return strategy;
  });
  // Preserve historical prompt bytes and native answer IDs where they were
  // already issued. This is wire compatibility, not a second review policy.
  const currentWire = workflow === "handoff";
  const focusedRequested = promises.focused;
  const map = await read(mapper, PurposeMapSchema, result => { inspectPurposeMap(result, sources); purposeObligations(result, critical); });
  if (!map) return emit("map business purpose", [mapper]);
  const mapping = inspectPurposeMap(map, sources);
  const obligations = purposeObligations(map, critical);
  await writeTextFile(join(purposeDir, "purpose-map.mmd"), purposeMermaid(map));
  await writeJsonFile(join(purposeDir, "purpose-map.json"), map);
  const mapAsset = packet("purpose-map.json", "Purpose map and unmapped regions (still in scope)", { map, unmapped: mapping.uncovered });
  const policy = purposeLensPolicy(bundle.intent_checkpoint, sources);
  const policyAsset = packet("lens-policy.json", "Confirmed exact lens selection, exclusions, and custom questions", policy);

  const designer = lane("lens_designer", map, "Lens designer",
    "Read lens-policy.json. If include is present, issue exactly those lens IDs; never issue an excluded lens. Otherwise choose project-specific lenses. Put each confirmed custom source region in that lens's primary or inspect regions. primary_regions are exclusive ownership; inspect_regions can overlap. Author the exact prompt for each lead, but do not preassign critical flows. Code off those flows still needs review.", currentWire ? PurposePlanSchema : LegacyPlanSchema, [index, mapAsset, policyAsset], "", true);
  if (currentWire) {
    const direction = focusedRequested
      ? "Use one primary question if the confirmed operation is coherent and no explicit lenses require separation. Only split distinct consequential questions. "
      : "This is a broad audit: assign distinct questions about caller-visible promises, not generic lens labels. Keep coupled steps with one owner. ";
    designer.promptText += "\n\n" + direction +
      (promises?.questions?.length ? "Assign these explicit design or behavior questions as ordinary review work. Put each question verbatim in its owner's authorized prompt: " +
        json(promises.questions) + "\n\n" : "") + "Record only a disputed boundary that could prevent an observable result as blocking_boundary. Follow source across assignments. Plan for product defects, not a fixed number of agents.";
    designer.semanticInputRevision = purposeDigest({ prior: designer.semanticInputRevision, prompt: designer.promptText });
    designer.id = "purpose_lens_designer_owned_" + designer.semanticInputRevision.slice(0, 24);
    designer.label = "Lead-owned primary question planning";
  }
  let plan = await read(designer, PurposePlanSchema);
  if (!plan) return emit("design lenses and write exact prompts", [designer]);

  // Mechanical ownership is mandatory. If challenged, a revised plan gets
  // a fresh independent check against the exact changed proposal.
  const seen = new Set<string>();
  const planChallenges: Array<{ selected: boolean; reasons: string[]; plan_digest: string }> = [];
  let sizing;
  for (;;) {
    sizing = inspectPurposePlan(plan, map, sources, policy);
    if (seen.has(sizing.plan_digest)) throw new Error("Lens-plan revision repeated a challenged proposal without changing it.");
    seen.add(sizing.plan_digest);
    const missingQuestions = promises.questions.filter(question => !plan!.lenses.some(lens => lens.prompt.includes(question)));
    const proposal = packet("lens-plan.json", "Exact authored prompts, coverage and workload", { plan, ...sizing,
      ...(missingQuestions.length ? { missing_confirmed_questions: missingQuestions } : {}) });
    // In a focused audit the admitted snapshot is the evidence universe, not an
    // instruction to assign every unrelated file to the one operation's owner.
    const misses = focusedRequested && plan.lenses.length === 1 ? 0 : sizing.ownership.uncovered.length;
    const conflicts = sizing.ownership.multiply_owned.length;
    const lensIssues = [...sizing.lens_selection_issues, ...missingQuestions.map(question => "No owner prompt addresses: " + question)];
    if (plan.lenses.some(lens => lens.id === independentBehaviorId)) {
      throw new Error("The primary plan cannot use the reserved independent assignment ID: " + independentBehaviorId);
    }
    const selection = {
      selected: promises.independent || (challengeOptional && (!!plan.blocking_boundary ||
        planChallenges.some(item => item.selected))),
      reasons: challengeMode === "full" ? ["independent plan review requested"]
        : plan.blocking_boundary ? [plan.blocking_boundary]
        : ["recheck-challenged-plan-revision"],
    };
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
      "Revise the complete proposal. Address the independent critique, all lens-selection issues, and all mechanical ownership gaps. Do not resubmit the same plan.", currentWire ? PurposePlanSchema : LegacyPlanSchema,
      [index, mapAsset, policyAsset, proposal, ...(verdict ? [packet("plan-critique.json", "Independent challenge", verdict)] : [])], "revision", true);
    const revised = await read(revision, PurposePlanSchema);
    if (!revised) return emit("revise the lens plan", [revision]);
    plan = revised;
  }

  const focused = focusedRequested && plan.lenses.length === 1;
  const focusedPaths = focused ? [...new Set([...plan.lenses[0]!.primary_regions, ...plan.lenses[0]!.inspect_regions]
    .map(region => region.path))] : undefined;
  if (focusedPaths && !focusedPaths.length) throw new Error("A focused question must name a starting source region.");
  const behaviorLens = {
    id: independentBehaviorId, purpose: "Independently trace an important caller journey",
    distinct_contribution: "Fresh discovery across the entire admitted audit scope",
    nodes: [], primary_regions: [], inspect_regions: [], prompt: "Select a caller journey from the factual evidence.",
  };
  const behaviorBinding = makePurposeReportBinding({ snapshotId: snapshot, lens: behaviorLens, sources, followupKey: "independent-discovery" });
  const bindings = plan.lenses.map(lens => makePurposeReportBinding({ snapshotId: snapshot, lens, sources }));
  const flowIndex = packet("purpose-coverage-index.json", "All flow and standalone-node IDs, with compact path boundaries", obligations.map(task => ({
    id: task.id, kind: task.kind, title: task.title, uncertainty: task.uncertainty,
    nodes: task.nodes.map(node => node.id),
    paths: task.paths.map(path => [path[0], path.at(-1), path.length - 1]),
  })));
  const flowPacket = packet("purpose-coverage.json", "Exact ordered paths, edges, and source regions; select only the relevant task IDs", obligations, true);
  const findingSchema = packet("finding-schema.json", "Exact native finding submission shape; read when emitting findings or resolving field questions", purposeSubmissionJsonSchema(), true);
  const discoverySubmissionId = (binding: typeof behaviorBinding) => "discovery-" + binding.assignment.assignment_id;
  function findingContract(binding: typeof behaviorBinding, legacy = false) {
    return packet("finding-contract.json", legacy
      ? "Native submission binding and empty-answer template; use finding-schema.json for exact finding fields"
      : "Native submission binding and empty-answer template", {
      question: binding.question, assignment_id: binding.assignment.assignment_id,
      empty_submission: { schema_version: binding.question.schema_version, snapshot_id: snapshot,
        question_id: binding.question.question_id, revision_id: binding.question.revision_id,
        assignment_id: binding.assignment.assignment_id,
        submission_id: legacy ? "<stable unique submission ID>" : discoverySubmissionId(binding), inspected_sources: [], evidence_ids: [], limitations: [],
        answer: { outcome: "clean", observations: [], findings: [], parts: [{ part_id: "assessment", outcome: "clean", observation_ids: [] }] },
      },
    });
  }
  // The behavior prompt has no dependency on the primary plan or handoffs.
  const behavior = !focused ? lane("behavior", map, "Independent audit-wide behavior reviewer",
    "Use the frozen scope. " + traceInstructions +
    " Include inspected_sources and at least one grounded observation for a clean result. Name material missing observations in support_requests.",
    LeadSchema, [index, packet("purpose-map.json", "Factual shared purpose map", map), flowIndex, flowPacket,
      findingSchema, findingContract(behaviorBinding)], "", true) : undefined;
  const leads = plan.lenses.map((lens, index) => {
    const slice = { goal: map.goal, nodes: map.nodes.filter(node => lens.nodes.includes(node.id)),
      edges: map.edges.filter(edge => lens.nodes.includes(edge.from) || lens.nodes.includes(edge.to)) };
    const definitions = policy.custom.filter(definition => definition.lens === canonicalPurposeLensId(lens.id));
    return lane(focused ? "focused_lead" : "lead", lens, (focused ? "Lead-owned focused review: " : "Lens lead: ") + lens.id,
      (currentWire ? "State trigger, expected and observed behavior, mechanism, caller effect and reason for severity in each candidate and its linked observations. For a clean result, report the condition tested, a source-grounded negative trace and its outcome. " : "") + "Apply the lens assignment. Choose relevant flows from the compact index, then consult exact detail for only those flows and trace their paths end to end. Different lenses may ask different questions about the same flow. Review relevant off-flow nodes for purpose and reachability without inventing a flow. " + traceInstructions + " Record all cited lines in inspected_sources; keep support requests separate." + (currentWire ? " Name the deciding observation and mark inaccessible if scope prevents getting it. For material questions prefer continuing the owner for a nearly complete trace, fresh discovery for an untraced interaction, or challenge for a genuine conflicting interpretation." : "") +
      (definitions.length ? " In custom_question_results include every confirmed question_key and part_id exactly once. Answer from the issued anchors and cite personally inspected code; if unresolved, state the missing evidence in outcome. Use the native assessment part for formal observations and findings." : " Omit custom_question_results.") + "\n\n# Approved assignment\n\n" + lens.prompt,
      currentWire ? LeadSchema : LegacyLeadSchema, [
        packet("lens-scope.json", "Lens assignment and purpose map slice", { ...lens, prompt: undefined, map: slice }),
        ...(definitions.length ? [packet("custom-lens.json", "Exact operator-confirmed questions, parts, expectations and source anchors", definitions)] : []),
        flowIndex, flowPacket, findingSchema,
        findingContract(bindings[index]!, !currentWire),
      ], lens.id, true);
  });
  const peer = lane("peer", map, "Independent peer comparison",
    "Return a cited comparison with specific costs, benefits, and limits. This work runs alongside lens review and does not substitute for source coverage.", PeerSchema, [mapAsset]);
  const acceptedAt = new Date().toISOString();
  function acceptDiscovery(binding: typeof behaviorBinding, lead: z.infer<typeof LeadSchema>) {
    const outcome = acceptPurposeSubmission(binding, lead.submission, acceptedAt);
    if (outcome.kind !== "accepted") throw new Error("Native review answer was not accepted for " + binding.lensId + ".");
    const native = outcome.record.submission;
    if ((currentWire || binding.lensId === independentBehaviorId) && native.submission_id !== discoverySubmissionId(binding)) {
      throw new Error("Copy the tool-assigned submission_id verbatim from finding-contract.json.");
    }
    if ((currentWire || binding.lensId === independentBehaviorId) && native.answer.outcome === "clean" && (!native.inspected_sources.length ||
        !native.answer.observations.some(item => item.kind === "source_confirmed" && item.source_refs.length))) {
      throw new Error("A zero-candidate review requires an inspected negative trace with a source-confirmed observation.");
    }
    const inspected = native.inspected_sources.map(source => ({
      path: source.path, start_line: source.start_line!, end_line: source.end_line!,
    }));
    validatePurposeTraces(obligations, lead.purpose_traces ?? [], inspected);
    measurePurposeCoverage(sources, [{owner: binding.lensId, regions: lead.support_requests.flatMap(request => request.regions)}]);
    return {native, inspected};
  }
  const answerLocations = new Map<string, string>();
  function registerAnswer(id: string, spec: FanoutLaneSpec) {
    const location = laneSubmissionPath(artifactsDir, spec.id);
    const prior = answerLocations.get(id);
    if (prior && prior !== location) throw new Error(`Duplicate native submission_id ${JSON.stringify(id)} in ${prior} and ${location}. Correct the later bound answer before continuing.`);
    answerLocations.set(id, location);
  }
  async function preloadSealedNativeIds(specs: readonly FanoutLaneSpec[]) {
    // Reserve already accepted IDs before racing simultaneous fresh inboxes.
    // A new duplicate must not win against an older seal merely by acquiring
    // the artifact lock first. The ordinary acceptance still validates the
    // sealed envelope, semantic binding, schema, and source references.
    await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
      for (const spec of specs) {
        const bytes = await readPurposeSeal(purposeSealPath(artifactsDir, spec.id));
        if (!bytes) continue;
        try {
          const raw = JSON.parse(bytes.toString("utf8")) as { result?: { submission?: { submission_id?: unknown } } } | null;
          const id = raw?.result?.submission?.submission_id;
          if (typeof id === "string") registerAnswer(id, spec);
        } catch (error) {
          throw await invalidPurposeSeal({ root, artifactsDir, lane: spec.id, bytes, error, assertOwnership });
        }
      }
    });
  }
  await preloadSealedNativeIds([...leads, ...(behavior ? [behavior] : [])]);
  const acceptedLeads: Array<ReturnType<typeof acceptPurposeSubmission>["record"]["submission"] | undefined> = [];
  let acceptedBehavior: (typeof acceptedLeads)[number];
  const behaviorResult = behavior ? await readSealed(behavior, LeadSchema, lead => {
    const {native} = acceptDiscovery(behaviorBinding, lead);
    if (lead.custom_question_results?.length) throw new Error("Audit-wide behavior review has no issued custom questions.");
    registerAnswer(native.submission_id, behavior);
    acceptedBehavior = native;
  }) : undefined;
  const [leadResults, peerResult] = await Promise.all([
    Promise.all(leads.map((spec, i) => readSealed(spec, LeadSchema, lead => {
      const {native, inspected} = acceptDiscovery(bindings[i]!, lead);
      const definitions = policy.custom.filter(definition => definition.lens === canonicalPurposeLensId(plan.lenses[i]!.id));
      validatePurposeCustomQuestionResults(definitions, lead.custom_question_results ?? [], inspected, sources);
      registerAnswer(native.submission_id, spec);
      acceptedLeads[i] = native;
    }))), currentWire ? Promise.resolve(undefined) : read(peer, PeerSchema),
  ]);
  const lensDecisions = plan.lenses.map((_lens, index) => {
    const lead = leadResults[index];
    const submission = acceptedLeads[index];
    return lead && submission ? { selected: promises.independent,
      reasons: [promises.independent ? "mode:full" : "mode:none"] } : undefined;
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
    if (challengeSubmissions[i]) registerAnswer(challengeSubmissions[i]!.submission_id, spec);
  })));
  const pending = [...leads.filter((_, index) => !leadResults[index]),
    ...challenges.filter((_, index) => !challengesRead[index]).map(item => item.lane),
    ...(behavior && !behaviorResult ? [behavior] : [])];
  {
    await writeJsonFile(join(purposeDir, "provisional-findings.json"), {
      snapshot, partial: true,
      pending_assignments: pending.map(spec => spec.id),
      candidates: [...acceptedLeads, acceptedBehavior].flatMap(answer => answer?.answer.findings.map(finding =>
        ({ answer_id: answer.submission_id, finding })) ?? []),
    });
  }
  provisionalBindings = [...bindings, ...(behavior ? [behaviorBinding] : [])];
  provisionalSubmissions = [...acceptedLeads, acceptedBehavior].filter((answer): answer is Submission => Boolean(answer));
  provisionalHolds = challengesRead.flatMap((result, i) => (result?.disputed_claims ?? []).map(finding_id => ({
    answer_id: acceptedLeads[challenges[i]!.leadIndex]!.submission_id, finding_id,
    disposition: "unresolved" as const, reason: "The independent review disputed this effect; reconciliation is pending.",
  })));
  if (pending.length) return emit("review primary questions and independent caller behavior", pending,
    sizing.leads.map(lead => lead.id + ": " + lead.authored_prompt_bytes + " authored prompt bytes; " + lead.expected_source_bytes + " unique assigned source bytes."));
  const challengeByLens = new Map(challenges.map((entry, i) => [entry.lens.id, { ...entry, result: challengesRead[i]! }] as const));
  const challengePolicy = { mode: challengeMode, plan: planChallenges,
    lenses: plan.lenses.map((lens, i) => ({ id: lens.id, ...lensDecisions[i]! })) };
  const claimed = [...plan.lenses.map((lens, i) => ({
    owner: lens.id, regions: acceptedLeads[i]!.inspected_sources.map(source => ({
      path: source.path, start_line: source.start_line!, end_line: source.end_line!,
    })),
  })), ...(acceptedBehavior ? [{ owner: "audit-wide-behavior", regions: acceptedBehavior.inspected_sources.map(source => ({
    path: source.path, start_line: source.start_line!, end_line: source.end_line!,
  })) }] : []), ...challenges.map(({ lens }, i) => ({ owner: "challenge:" + lens.id, regions: challengesRead[i]!.inspected }))];
  const preliminary = measurePurposeCoverage(sources, claimed);
  const leadTraces = plan.lenses.map((lens, i) => ({ reviewer: lens.id, traces: leadResults[i]!.purpose_traces ?? [] }));
  if (behaviorResult) leadTraces.push({ reviewer: "audit-wide-behavior", traces: behaviorResult.purpose_traces ?? [] });
  const missing = purposeTraceCoverage(obligations, leadTraces).filter(row => !row.checked_by.length);
  const gapTasks = new Map<number, PurposeObligation[]>();
  for (const gap of missing) {
    const task = obligations.find(item => item.id === gap.id)!;
    if (focused || (task.kind === "flow" && !task.paths.length)) continue; // Mapping failure is a report limitation, not an empty trace request.
    const i = nearestPurposeLens(task, plan.lenses);
    const tasks = gapTasks.get(i) ?? [];
    tasks.push(task);
    gapTasks.set(i, tasks);
  }
  type Request = z.infer<typeof SupportSchema>;
  const inaccessible: Request[] = [];
  const followupOwners = plan.lenses.map((lens, i) => ({
    lens, lead: leadResults[i]!, native: acceptedLeads[i]!, originalBinding: bindings[i]!, tasks: gapTasks.get(i) ?? [],
  }));
  if (behaviorResult && acceptedBehavior) followupOwners.push({lens: behaviorLens, lead: behaviorResult,
    native: acceptedBehavior, originalBinding: behaviorBinding, tasks: []});
  const coverageOnlyRequests = new Set<Request>();
  const sourceRangeRequests = new Set<Request>();
  const support = followupOwners.flatMap(({lens, lead, native, originalBinding, tasks}) => {
    const requests = [...lead.support_requests, ...(challengeByLens.get(lens.id)?.result.followups ?? [])].filter(request => {
      if (request.action !== "inaccessible") return true;
      inaccessible.push(request);
      return false;
    });
    for (const task of tasks) {
    const request: Request = {
      question: "Complete or explicitly leave unresolved " + task.id + ": " + task.title,
      why: "No lead submitted a complete trace of this " + task.kind + ".",
      regions: task.nodes.flatMap(node => node.regions),
    };
    coverageOnlyRequests.add(request);
    requests.push(request);
    }
    const missed = lens.primary_regions.flatMap(owned => preliminary.uncovered.filter(region =>
      region.path === owned.path && region.start_line <= owned.end_line && region.end_line >= owned.start_line
    ).map(region => ({ path: owned.path, start_line: Math.max(owned.start_line, region.start_line),
      end_line: Math.min(owned.end_line, region.end_line) })));
    if (!focused && missed.length) {
      const request: Request = { question: "Inspect the unreviewed part of this lens's primary scope.",
      why: "The lead and challenge did not report inspecting these code regions.", regions: missed };
      coverageOnlyRequests.add(request);
      sourceRangeRequests.add(request);
      requests.push(request);
    }
    const grouped = new Map<NonNullable<Request["action"]>, Request[]>();
    for (const request of requests) {
      const route = request.action === "challenge" && !challengeOptional
        ? "continue_owner" : request.action ?? "fresh_discovery";
      const group = grouped.get(route) ?? [];
      group.push(request);
      grouped.set(route, group);
    }
    return [...grouped].map(([action, requests]) => {
    const assignedTasks = action === "fresh_discovery" ? tasks : [];
    const regions = requests.flatMap(request => request.regions);
    measurePurposeCoverage(sources, [{ owner: lens.id, regions }]);
    const binding = makePurposeReportBinding({
      snapshotId: snapshot, lens: { ...lens, primary_regions: regions, inspect_regions: [] }, sources,
      followupKey: purposeDigest(requests),
    });
    const sameOwner = action === "continue_owner";
    const spec = lane(sameOwner ? "owner_followup" : "targeted_followup", { lens, requests }, (sameOwner ? "Continue with original owner: " : action === "challenge" ? "Challenge the named interpretation: " : "Targeted follow-up: ") + lens.id,
      "Answer only attached requests. Report only actual inspection in inspected, as repo-relative inclusive 1-based ranges. " + traceInstructions + " Use each issued task ID at most once; omit purpose_traces if no tasks were issued." + (action === "challenge" ? " Compare the competing interpretations against source and name the deciding observation." : ""),
      [
        "Use this compact result inside the bound review envelope:",
        '{"narrative":"What the inspection established","inspected":[{"path":"relative/file","start_line":1,"end_line":1}],"unresolved":[]}',
        'Optional trace entry: {"id":"issued-task-id","status":"unresolved","evidence":[],"outcome":"Explain the unresolved gap"}. Use real source paths, ranges and IDs; do not copy example values.',
        "Only for a concrete new defect, add the optional native submission using the exact schema in followup-result-schema.json. Copy the question_id, revision_id and assignment_id from followups.json; the sole part_id is assessment, with both outcomes set to findings. Link each defect to a source-confirmed observation for assessment and cite only exact inspected ranges, with at least one finding citation in the issued regions. Put all native inspected_sources within the outer inspected ranges. Use only issued evidence IDs, or empty arrays if none. Otherwise omit submission.",
      ].join("\n") + (currentWire ? "\nCopy the exact submission_id from followups.json if you return a candidate." : ""), [
        packet("followup-result-schema.json", "Canonical result schema (open if submitting a new defect or needing exact field definitions)", z.toJSONSchema(PurposeSupportResultSchema), true),
        packet("followups.json", "Reader requests and remaining coverage", { lens_id: lens.id, requests, purpose_tasks: assignedTasks, assignment: binding.assignment, ...(currentWire ? { submission_id: discoverySubmissionId(binding) } : {}) }),
        ...(sameOwner ? [packet("established-trace.json", "Original owner handoff", {assignment_id: originalBinding.assignment.assignment_id, handoff: lead})] : []),
        packet("prior-claims.json", "Already reported claims: don't re-nominate them", [
          ...native.answer.findings,
          ...(challengeSubmissions[challenges.findIndex(item => item.lens.id === lens.id)]?.answer.findings ?? []),
        ].map(
          ({ finding_id, claim, consequence }) => ({ finding_id, claim, consequence }))),
      ], "followup:" + lens.id, true);
    return { binding, spec, tasks: assignedTasks, action, coverageOnly: requests.every(request => coverageOnlyRequests.has(request)),
      requiredSourceRanges: requests.filter(request => sourceRangeRequests.has(request)).flatMap(request => request.regions) };
    });
  });
  await preloadSealedNativeIds(support.map(item => item.spec));
  const supportResults = await Promise.all(support.map(({ spec, binding, tasks }) => readSealed(spec, PurposeSupportResultSchema, result => {
    const candidate = acceptPurposeSupport(binding, result, sources, acceptedAt);
    if (currentWire && candidate && candidate.submission_id !== discoverySubmissionId(binding)) {
      throw new Error("Copy the tool-assigned submission_id from followups.json.");
    }
    validatePurposeTraces(tasks, result.purpose_traces ?? [], result.inspected);
    if (candidate) registerAnswer(candidate.submission_id, spec);
  })));
  function preserveProvisionalSupport(binding: Binding, result: z.infer<typeof PurposeSupportResultSchema>) {
    if (!result.submission) return;
    const candidate = acceptPurposeSupport(binding, result, sources, acceptedAt);
    if (!candidate) return;
    provisionalBindings.push(binding);
    provisionalSubmissions.push(candidate);
    provisionalHolds.push(...candidate.answer.findings.map(finding => ({
      answer_id: candidate.submission_id, finding_id: finding.finding_id, disposition: "unresolved" as const,
      reason: "The accepted follow-up cited inspected source; its independent verification is still pending.",
    })));
  }
  function provisionalCoverage(
    accepted: ReadonlyArray<z.infer<typeof PurposeSupportResultSchema>>,
    material: readonly PurposeObligation[],
    requireRanges: boolean,
    traceReviews?: Parameters<typeof purposeTraceCoverage>[1],
  ) {
    const current = residualPurposeCoverage({
      sources, obligations: material, requireRanges,
      ...(focusedPaths ? { requiredPaths: focusedPaths } : {}),
      inspections: [...claimed, ...accepted.map((result, i) => ({ owner: "support:" + i, regions: result.inspected }))],
      traces: traceReviews ?? [...leadTraces, ...accepted.map((result, i) => ({ reviewer: "support:" + i, traces: result.purpose_traces ?? [] }))],
      blockers: [],
    });
    provisionalGaps = [
      ...current.requiredRanges.map(region => "Uninspected required range " + sourceRegionLabel(region)),
      ...current.unresolved.map(row => "Unresolved " + row.id + ": " + (row.mapping_limit ??
        (row.unresolved.map(item => item.reason).join("; ") || "No complete source trace submitted."))),
    ];
  }
  const outstandingSupport = support.filter((_, i) => !supportResults[i]);
  const outstanding = outstandingSupport.map(({ spec }) => spec);
  if (outstanding.some(spec => !unavailableLanes.has(spec.id)) || (opts.pause && outstanding.length)) {
    const answered = supportResults.flatMap((item, i) => {
      if (!item) return [];
      preserveProvisionalSupport(support[i]!.binding, item);
      return [item];
    });
    provisionalCoverage(answered, obligations, promises.coverage === "comprehensive");
    return emit("inspect named remaining gaps", outstanding);
  }
  // Unavailable supplemental work does not freeze accessible coverage. The
  // original packets remain bound and are included again at the resume boundary.
  for (let i = supportResults.length - 1; i >= 0; i--) {
    if (supportResults[i]) continue;
    support.splice(i, 1);
    supportResults.splice(i, 1);
  }
  // Supplementary work is replayed from sealed handoffs. Partial answers only
  // remove the exact ranges and checked behaviors they establish.
  const comprehensive = promises?.coverage === "comprehensive";
  const isRequiredTask = (task: PurposeObligation) => {
    if (!focusedPaths) return true;
    if (task.nodes.some(node => node.regions.some(region => focusedPaths.includes(region.path)))) return true;
    const native = critical.find(flow => "flow:" + flow.id === task.id);
    return [...(native?.paths ?? []), ...(native?.entrypoints ?? [])].some(ref =>
      focusedPaths.some(path => ref === path || ref.startsWith(path + ":")));
  };
  const ordinarySupportCount = supportResults.length;
  const coverageBlockers: ScopeCoverageBlock[] = [];
  const blockedRounds = new Map<ScopeCoverageBlock, number>();
  const retryPath = join(purposeDir, "coverage-retry.json");
  const savedRetry = await readOptionalJsonFile<{ version: 1; snapshot: string; base: string; rounds: number[] }>(retryPath);
  const retryRounds = savedRetry?.version === 1 && savedRetry.snapshot === snapshot && savedRetry.base === base &&
    savedRetry.rounds.every(round => Number.isSafeInteger(round) && round >= 0) ? savedRetry.rounds : [];
  const residualAssignments: ResidualAssignment[] = [];
  // Derived from the accepted round history, so a plain resume cannot reset the stop.
  const lastResidualMiss = new Map<string, number>();
  const coverageHistory: Array<{ assignment: ResidualAssignment; narrative: string; unresolved: string[];
    inspected: z.infer<typeof CoverageResultSchema>["inspected"] }> = [];
  type FrozenCoverageLane = { task: ResidualAssignment; previous: typeof coverageHistory; traces: z.infer<typeof PurposeTraceSchema>[] };
  type FrozenRepair = { repair: Array<{ task: PurposeObligation; reason: string }>; revisiting?: true };
  type FrozenRound = FrozenCoverageLane[] | FrozenRepair;
  const roundsPath = join(purposeDir, "coverage-rounds-" + purposeDigest({ base, plan }).slice(0, 20) + ".json");
  const rounds = (await readOptionalJsonFile<FrozenRound[]>(roundsPath)) ?? [];
  const saveRound = async (frozen: FrozenRound) => {
    if (opts.pause) return;
    await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
      const live = (await readOptionalJsonFile<FrozenRound[]>(roundsPath)) ?? [];
      if (purposeDigest(live) !== purposeDigest(rounds)) throw new Error("Coverage handoff advanced concurrently; resume with next-step.");
      rounds.push(frozen);
      await assertOwnership();
      await writeJsonFile(roundsPath, rounds);
    });
  };
  let deferred: FanoutLaneSpec[] = [...outstanding];
  const contextUnavailable: ScopeCoverageBlock[] = [];
  const unavailableCoverage = new Map<ScopeCoverageBlock, string>();
  const explicitlyOpen = new Set([...leadTraces.flatMap(item => item.traces),
    ...supportResults.flatMap(item => item!.purpose_traces ?? [])].filter(trace => trace.status === "unresolved").map(trace => trace.id));
  let required = obligations.filter(task => isRequiredTask(task) &&
    (comprehensive || task.kind === "flow" || explicitlyOpen.has(task.id)));
  const requiredTracePackets = () => new Map(required.flatMap(task =>
    splitPurposePaths(task).map(path => [path.id, { task, digest: purposeDigest(path) }] as const)));
  const repairReceipts: z.infer<typeof PurposeMapRepairSchema>["repairs"] = [];
  const attemptedRepairs = new Map<string, number>();
  const staleBefore = new Map<string, number>();
  const repaired = new Map<string, PurposeObligation>();
  const currentTraces = (traces: readonly z.infer<typeof PurposeTraceSchema>[], index: number) =>
    traces.filter(trace => index >= (staleBefore.get(trace.id) ?? -1));
  const rangesRemain = (regions: readonly SourceRegion[], uncovered: readonly SourceRegion[]) =>
    uncovered.some(gap => regions.some(region => region.path === gap.path &&
      region.start_line <= gap.end_line && gap.start_line <= region.end_line));
  const remainingSupplement = (item: (typeof support)[number], uncovered: readonly SourceRegion[],
    traces: Parameters<typeof purposeTraceCoverage>[1]) =>
    !item.coverageOnly || rangesRemain(item.requiredSourceRanges, uncovered) ||
      purposeTraceCoverage(item.tasks.map(task => repaired.get(task.id) ?? task), traces).some(row => !row.checked_by.length);
  const supplementalInspections = (results = supportResults) => [...leadTraces.map(item => ({
    ...item, traces: currentTraces(item.traces, -1),
  })), ...results.map((result, i) => ({
    reviewer: "support:" + i, traces: currentTraces(result!.purpose_traces ?? [], i),
  }))];
  let residual;
  for (let round = 0;; round++) {
    const retryFrom = retryRounds.filter(through => through <= round).at(-1) ?? 0;
    const activeBlockers = coverageBlockers.filter(blocker => blockedRounds.get(blocker)! >= retryFrom);
    residual = residualPurposeCoverage({
      sources, obligations: required, requireRanges: comprehensive,
      ...(focusedPaths ? { requiredPaths: focusedPaths } : {}),
      inspections: [...claimed, ...supportResults.map((result, i) => ({ owner: "support:" + i, regions: result!.inspected }))],
      traces: supplementalInspections(),
      blockers: [...activeBlockers, ...contextUnavailable],
    });
    const uncoveredForSupplement = residual.inspection.uncovered;
    const tracesForSupplement = supplementalInspections();
    deferred = [...outstandingSupport.filter(item =>
      remainingSupplement(item, uncoveredForSupplement, tracesForSupplement)).map(item => item.spec),
      ...deferred.filter(spec => !outstandingSupport.some(item => item.spec.id === spec.id))];
    provisionalGaps = [
      ...residual.requiredRanges.map(region => "Uninspected required range " + sourceRegionLabel(region)),
      ...residual.unresolved.map(row => "Unresolved " + row.id + ": " + (row.mapping_limit ?? (row.unresolved.map(item => item.reason).join("; ") || "No complete source trace submitted."))),
    ];
    const issued = rounds[round];
    const tasks = issued ? [] : assignResidualPurposeCoverage(residual, residualAssignments);
    const toRepair: FrozenRepair["repair"] = issued && !Array.isArray(issued) ? issued.repair :
      !issued ? residual.unresolved.flatMap(row => {
        if ((attemptedRepairs.get(row.id) ?? -1) >= retryFrom) return [];
        const task = required.find(item => item.id === row.id)!;
        const packetIds = new Set([row.id, ...splitPurposePaths(task).map(path => path.id)]);
        const assigned = coverageHistory.filter(item => item.assignment.kind === "behavior" && packetIds.has(item.assignment.task.id));
        // Historical reviewers described bad mappings in prose. This signal only routes a second
        // look; the accepted source-grounded mapper decision is what can change the obligation.
        const mappingConcerns = [...row.unresolved.map(item => item.reason), ...assigned.flatMap(item => item.unresolved),
          ...coverageBlockers.filter(block => block.assignment.kind === "behavior" && packetIds.has(block.assignment.task.id)).map(coverageBlockerText)]
          .filter(reason => /\b(map(?:s|ped|ping)?|wrong (?:entry ?point|route)|off[- ]flow)\b/i.test(reason));
        if (!row.mapping_limit && !mappingConcerns.length && task.nodes.length && task.nodes.every(node => node.regions.length)) return [];
        return [{ task, reason: [row.mapping_limit, ...mappingConcerns]
          .filter(Boolean).join("; ") || "At least one mapped node lacks a source anchor." }];
      }).slice(0, 8) : [];
    if (toRepair.length) {
      const revisiting = issued && !Array.isArray(issued) ? issued.revisiting :
        toRepair.some(({ task }) => attemptedRepairs.has(task.id));
      if (!issued) await saveRound({ repair: toRepair, ...(revisiting ? { revisiting: true } : {}) });
      for (const { task } of toRepair) {
        if ((attemptedRepairs.get(task.id) ?? -1) >= retryFrom ||
            purposeDigest(required.find(item => item.id === task.id)) !== purposeDigest(task)) {
          throw new Error("Saved map repair refers to an unissued or changed obligation: " + task.id);
        }
        attemptedRepairs.set(task.id, round);
      }
      const spec = lane("mapper", { round, toRepair }, "Repair unresolved behavior mapping",
        "Re-read the frozen source before retrying these traces. For each issued ID, cite the decisive pinned source and explain whether the existing route is sound (keep), " +
        "give a corrected complete entry-to-observable-outcome route (route), or reclassify it as an independently reviewable responsibility (module). " +
        "A module is for real responsibilities without a critical-flow route, not for avoiding a hard trace. In either case preserve the original behavior ID and the scope of its question. " +
        "Give every node addressable source ranges. Preserve and cite any originally anchored outcome; if the evidence cannot connect the proposed route to that outcome, keep the original obligation open. Do not claim the corrected obligation has been traced; a separate reviewer will do that." +
        (revisiting ? " This is an explicit retry: preserve each already checked path unchanged when possible. For mutually exclusive outcomes, use separate paths with separate terminal nodes and narrow source ranges. Retain each original outcome on the path that actually reaches it." : ""),
        PurposeMapRepairSchema, [packet("coverage-map-repair.json", "Bound unresolved mapping obligations", toRepair)], "coverage-map-repair", true);
      const answer = await readSealed(spec, PurposeMapRepairSchema,
        result => { applyPurposeMapRepairs(toRepair.map(item => item.task), result, sources); });
      if (!answer && !unavailableLanes.has(spec.id)) {
        for (const [i, item] of support.entries()) preserveProvisionalSupport(item.binding, supportResults[i]!);
        return emit("repair behavior mapping before retrying traces", [spec]);
      }
      if (!answer) {
        deferred.push(spec);
        continue;
      }
      repairReceipts.push(...answer.repairs);
      const changes = applyPurposeMapRepairs(toRepair.map(item => item.task), answer, sources);
      const retired = new Set<string>();
      for (const { task } of toRepair) {
        const replacement = changes.get(task.id);
        if (!replacement) continue;
        repaired.set(task.id, replacement);
        const priorPackets = splitPurposePaths(task);
        const replacementPackets = splitPurposePaths(replacement);
        const unchangedPaths = new Set(revisiting ? priorPackets.filter(path => replacementPackets.some(next =>
          next.id === path.id && purposeDigest(next) === purposeDigest(path))).map(path => path.id) : []);
        for (const id of new Set([task.id, ...[...priorPackets, ...replacementPackets]
          .map(path => path.id).filter(id => !unchangedPaths.has(id))])) {
          staleBefore.set(id, supportResults.length);
          retired.add(id);
        }
      }
      required = required.map(task => changes.get(task.id) ?? task);
      for (let i = coverageBlockers.length - 1; i >= 0; i--) {
        const item = coverageBlockers[i]!;
        if (item.assignment.kind === "behavior" && retired.has(item.assignment.task.id)) coverageBlockers.splice(i, 1);
      }
      for (let i = contextUnavailable.length - 1; i >= 0; i--) {
        const item = contextUnavailable[i]!;
        if (item.assignment.kind !== "behavior" || !retired.has(item.assignment.task.id)) continue;
        const oldLane = unavailableCoverage.get(item);
        deferred = deferred.filter(spec => spec.id !== oldLane);
        contextUnavailable.splice(i, 1);
      }
      continue;
    }
    if (!issued && !tasks.length) {
      if (deferred.length) break;
      if (!opts.pause && opts.retryCoverage && activeBlockers.length) {
        await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
          await assertOwnership();
          await writeJsonFile(retryPath, { version: 1, snapshot, base, rounds: [...retryRounds, round] });
        });
        return preparePurposeAuditStep({ ...opts, retryCoverage: false });
      }
      break;
    }
    const tracePackets = requiredTracePackets();
    const frozen = (Array.isArray(issued) ? issued : undefined) ?? tasks.map(task => {
      const relevant = task.kind === "behavior"
        ? coverageHistory.filter(item => item.assignment.kind === "behavior" &&
          purposeDigest(item.assignment.task) === purposeDigest(task.task))
        : coverageHistory.filter(item => item.assignment.kind === "ranges" && item.assignment.regions.some(prior =>
          task.regions.some(region => prior.path === region.path && prior.start_line <= region.end_line && region.start_line <= prior.end_line)));
      const traces = task.kind === "behavior" ? supplementalInspections().flatMap(item => item.traces).filter(trace =>
        trace.id === task.task.id || trace.id === tracePackets.get(task.task.id)?.task.id) : [];
      return { task, previous: relevant.slice(-2), traces: traces.slice(-4) };
    });
    if (!issued) await saveRound(frozen);
    const lanes = frozen.map(({ task, previous, traces }) => {
      measurePurposeCoverage(sources, [{ owner: "residual work", regions: task.regions }]);
      if (task.kind === "behavior" && tracePackets.get(task.task.id)?.digest !== purposeDigest(task.task)) {
        throw new Error("Saved coverage handoff refers to changed behavior: " + task.task.id);
      }
      const lens = task.kind === "behavior" ? plan.lenses[nearestPurposeLens(task.task, plan.lenses)]! :
        plan.lenses.find(item => item.primary_regions.some(region => region.path === task.regions[0]!.path &&
          region.start_line <= task.regions[0]!.end_line && region.end_line >= task.regions[0]!.start_line)) ?? plan.lenses[0]!;
      const label = task.kind === "behavior" ? task.task.title : task.regions.map(sourceRegionLabel).join(", ");
      const taskId = purposeDigest({ task, round });
      const binding = makePurposeReportBinding({ snapshotId: snapshot, sources, followupKey: "coverage:" + taskId,
        lens: { ...lens, primary_regions: task.regions, inspect_regions: [] } });
      const purposeTasks = task.kind === "behavior" ? [task.task] : [];
      const spec = lane("targeted_followup", { task, round }, "Residual coverage: " + label,
        "Inspect only the issued source question or trace. List evidence actually inspected; a file read or empty answer is not a trace. " +
        traceInstructions + " Return blocker only when evidence needed for the specific obligation is genuinely inaccessible; state the missing observation, barrier, and why another permitted route cannot settle it. " +
        "If you found a supported defect, use the attached assignment and tool-named submission ID. Do not repeat known claims.",
        CoverageResultSchema, [packet("followups.json", "Exact residual work", {
          task, assignment: binding.assignment, purpose_tasks: purposeTasks, submission_id: discoverySubmissionId(binding),
        }), ...(previous.length || traces.length ? [packet("earned-coverage.json",
          "Earlier reaches and named gaps (reuse evidence; try a different deciding observation)", { previous, traces })] : []), findingContract(binding), findingSchema], taskId, true);
      return { action: "fresh_discovery" as const, spec, binding, tasks: purposeTasks, task,
        coverageOnly: false, requiredSourceRanges: [] };
    });
    await preloadSealedNativeIds(lanes.map(item => item.spec));
    const responses = await Promise.all(lanes.map(({ spec, binding, tasks }) =>
      readSealed(spec, CoverageResultSchema, answer => {
        const candidate = acceptPurposeSupport(binding, answer, sources, acceptedAt);
        if (candidate && candidate.submission_id !== discoverySubmissionId(binding)) {
          throw new Error("Copy the tool-assigned submission_id from followups.json.");
        }
        validatePurposeTraces(tasks, answer.purpose_traces ?? [], answer.inspected);
        if (candidate) registerAnswer(candidate.submission_id, spec);
      })));
    const waiting = lanes.flatMap(({ spec }, i) => responses[i] ? [] : [spec]);
    if (waiting.some(spec => !unavailableLanes.has(spec.id)) || (opts.pause && waiting.length)) {
      for (const [i, item] of support.entries()) preserveProvisionalSupport(item.binding, supportResults[i]!);
      const landed = responses.flatMap((answer, i) => {
        if (!answer) return [];
        preserveProvisionalSupport(lanes[i]!.binding, answer);
        return [answer];
      });
      const available = [...supportResults.map(result => result!), ...landed];
      provisionalCoverage(available, required, comprehensive, supplementalInspections(available));
      return emit("review remaining required ranges and behaviors", [...waiting, ...deferred]);
    }
    for (const [i, item] of lanes.entries()) {
      const answer = responses[i];
      if (!answer) {
        deferred.push(item.spec);
        const blocker = { assignment: item.task, reason: {
          missing_observation: item.spec.label, prevented_by: "The requested reviewer context is unavailable.",
          alternative_unavailable_because: "Resume this same bound assignment in an available reviewer context.",
        } };
        contextUnavailable.push(blocker);
        unavailableCoverage.set(blocker, item.spec.id);
        continue;
      }
      support.push(item);
      supportResults.push(answer);
      residualAssignments.push(item.task);
      coverageHistory.push({ assignment: item.task, narrative: answer.narrative, unresolved: answer.unresolved, inspected: answer.inspected });
      const taskKey = purposeDigest(item.task);
      const madeProgress = addsResidualInspection(item.task, residual.inspection.uncovered, answer.inspected) ||
        (item.task.kind === "behavior" && !!purposeTraceCoverage([item.task.task], [
          { reviewer: item.spec.id, traces: answer.purpose_traces ?? [] },
        ])[0]?.checked_by.length);
      const repeatedMiss = !madeProgress && (lastResidualMiss.get(taskKey) ?? -1) >= retryFrom;
      if (madeProgress) lastResidualMiss.delete(taskKey);
      else if (!answer.blocker) lastResidualMiss.set(taskKey, round);
      const blocked: ScopeCoverageBlock | undefined = answer.blocker ? { assignment: item.task, reason: answer.blocker }
        : repeatedMiss ? { assignment: item.task, stalled: true, reason: {
          missing_observation: item.spec.label,
          prevented_by: "Two accepted attempts at this exact obligation added no required inspection or checked trace.",
          alternative_unavailable_because: "Try a different deciding observation or reviewer using the same frozen source.",
        } } : undefined;
      if (blocked) {
        coverageBlockers.push(blocked);
        blockedRounds.set(blocked, round);
      }
    }
  }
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
  for (const [i, candidate] of supportCandidates.entries()) {
    if (supportVerification[i]) {
      provisionalBindings.push(candidate.binding);
      provisionalSubmissions.push(candidate.submission);
      provisionalHolds.push(...followupHolds[i]!);
    }
  }
  if (unverified.length) return emit("verify discoveries from targeted follow-up", [...unverified, ...deferred]);
  if (deferred.length) return emit("resume required coverage with an available reviewer context", deferred);
  const extraInspections = [...challengesRead, ...supportResults, ...supportVerification];
  // The original claims already include each independent challenger. Keep
  // owner identities stable when later synthesis checks extend the union.
  const reviewClaims = [...claimed, ...supportResults.map((result, i) => ({
    owner: "followup:" + i, regions: result!.inspected,
  })), ...supportVerification.map((result, i) => ({ owner: "followup-verifier:" + i, regions: result!.inspected }))];
  const inspected = measurePurposeCoverage(sources, reviewClaims);
  const acceptedTraces = supplementalInspections();
  const traceCoverage = purposeTraceCoverage(obligations.map(task => repaired.get(task.id) ?? task),
    acceptedTraces.map((review, i) => {
      const binding = support[i - leadTraces.length]?.binding;
      return binding ? { ...review, reviewer: "follow-up:" + binding.lensId } : review;
    }));
  const criticalGaps = traceCoverage.filter(row => {
    if (row.checked_by.length || (!required.some(task => task.id === row.id) && !row.unresolved.length && !row.mapping_limit)) return false;
    return isRequiredTask(obligations.find(item => item.id === row.id)!);
  })
    .map(row => "Unresolved " + row.id + ": " + (row.mapping_limit ?? (row.unresolved.map(item => item.reason).join("; ") || "No complete source trace submitted.")) +
      (row.remaining_paths?.length ? " Unchecked alternate paths: " + row.remaining_paths.join(", ") + "." : ""));
  const supersededSupplementalPackets = outstandingSupport.filter(item =>
    !remainingSupplement(item, inspected.uncovered, acceptedTraces)).map(item => ({
      packet_id: item.spec.id, required_ranges: item.requiredSourceRanges, required_behaviors: item.tasks.map(task => task.id),
    }));
  const results = { leads: leadResults,
    ...(supersededSupplementalPackets.length ? { superseded_supplemental_packets: supersededSupplementalPackets } : {}),
    challenges: plan.lenses.map(lens => challengeByLens.get(lens.id)?.result ?? null),
    challenge_policy: challengePolicy, followups: supportResults, purpose_trace_coverage: traceCoverage,
    followup_verification: supportCandidates.map(({ binding, submission, origin }, i) => ({
      lens_id: binding.lensId, submission_id: submission.submission_id, origin, result: supportVerification[i],
    })),
    ...(behavior && behaviorResult ? { independent_behavior: { assignment: behaviorBinding.assignment,
      input_revision: behavior.semanticInputRevision, first_handoff: await readOptionalJsonFile(join(purposeDir, "sealed", behavior.id + ".json")) } } : {}),
    peer: peerResult, inaccessible, inspection: inspected };
  const submissionPath = (spec: FanoutLaneSpec) => laneSubmissionPath(artifactsDir, spec.id);
  const compact = buildPurposeSynthesisIndex({ snapshot, goal: map.goal, coverage: inspected,
    supplemental: support.map((item, i) => {
      const {binding, spec, action} = item;
      const result = supportResults[i]!;
      const verified = supportCandidates.findIndex(item => item.binding.question.question_id === binding.question.question_id);
      return { owner: binding.lensId, path: join(purposeDir, "sealed", spec.id + ".json"),
        unresolved: remainingSupplement(item, inspected.uncovered, acceptedTraces) ? result.unresolved : [],
        ...(action === "challenge" ? { decision: result.narrative, inspected: result.inspected } : {}),
        submission: result.submission, ...(verified < 0 ? {} : {verification: {
          path: submissionPath(supportCandidates[verified]!.spec), decisions: supportVerification[verified]!.decisions,
        }}) };
    }),
    ...(peerResult ? { peer: { comparison: peerResult.comparison, path: submissionPath(peer) } } : {}),
    lenses: plan.lenses.map((lens, i) => {
      const challengedCandidate = supportCandidates.findIndex(item => item.binding.lensId === lens.id && item.origin === "challenge");
      const challenge = challengeByLens.get(lens.id);
      return {
        id: lens.id, purpose: lens.purpose, distinct_contribution: lens.distinct_contribution,
        submission: acceptedLeads[i]!, leadPath: join(purposeDir, "sealed", leads[i]!.id + ".json"),
        ...(challenge ? { challenge: { path: submissionPath(challenge.lane), disputed_claims: challenge.result.disputed_claims } } : {}),
        ...(challengedCandidate >= 0 ? { challengeCandidate: { submission: supportCandidates[challengedCandidate]!.submission,
          verification: { path: submissionPath(supportCandidates[challengedCandidate]!.spec),
            decisions: supportVerification[challengedCandidate]!.decisions } } } : {}),
      };
    }).concat(acceptedBehavior && behavior ? [{ id: behaviorLens.id, purpose: behaviorLens.purpose,
      distinct_contribution: behaviorLens.distinct_contribution, submission: acceptedBehavior,
      leadPath: join(purposeDir, "sealed", behavior.id + ".json") }] : []),
  });
  const submissions = [...acceptedLeads.map(lead => lead!), ...(acceptedBehavior ? [acceptedBehavior] : []), ...supportCandidates.map(item => item.submission)];
  const issuedDisputes = challengesRead.flatMap((result, i) => result!.disputed_claims.map(finding_id =>
    ({ answer_id: acceptedLeads[challenges[i]!.leadIndex]!.submission_id, finding_id })));
  const receipts: SynthesisCheckReceipt[] = [];
  const priorDecisions: Array<z.infer<typeof PurposeSynthesisSchema>> = [];
  const checksPaths: string[] = [];
  const synthesisRevisions: string[] = [];
  const synthesisRetryPath = join(purposeDir, "synthesis-retry-" + purposeDigest({ base, plan }).slice(0, 20) + ".json");
  const reopened = (await readOptionalJsonFile<string[]>(synthesisRetryPath)) ?? [];
  let reopenedDecision: z.infer<typeof PurposeSynthesisSchema> | undefined;
  const reopenedClaims: Array<z.infer<typeof PurposeSynthesisSchema>["disputes"][number]["claim"]> = [];
  let retryRequested = opts.retrySynthesis && !opts.pause;
  let final: z.infer<typeof PurposeSynthesisSchema>;
  // The projection also carries verifier-owned holds, which synthesis cannot change.
  const synthesisHasOpenWork = (decision: z.infer<typeof PurposeSynthesisSchema>) =>
    decision.unresolved.length > 0 || decision.disputes.some(dispute => dispute.disposition === "unresolved");
  let projected: { findings: ReturnType<typeof buildPurposeReport>; inspection: typeof inspected;
    projection: ReturnType<typeof validatePurposeSynthesis> } | undefined;
  const validate = async (decision: z.infer<typeof PurposeSynthesisSchema>) => {
    if (!challengeOptional && decision.checks.some(check => check.kind === "claim_challenge")) {
      throw new Error("Optional claim challenge was explicitly disabled at audit intake. Keep the disagreement visible.");
    }
    const projection = validatePurposeSynthesis({ decision, submissions, issuedDisputes,
      leadAnswerIds: [...acceptedLeads.map(lead => lead!.submission_id), ...(acceptedBehavior ? [acceptedBehavior.submission_id] : [])],
      followupHolds: followupHolds.flat(), receipts, sources,
      reopenedClaims });
    if (decision.checks.length) return;
    const checked = receipts.flatMap(receipt => receipt.answer.inspected);
    const inspection = receipts.length
      ? measurePurposeCoverage(sources, [...reviewClaims, ...receipts.map(({ id, answer }) => ({
        owner: "synthesis:" + id, regions: answer.inspected,
      }))])
      : inspected;
    const findings = buildPurposeReport({
      bindings: [...bindings, ...(behavior ? [behaviorBinding] : []), ...supportCandidates.map(item => item.binding)], submissions, ...projection,
      auditRead: await readAuditReadState(sourceRoot, null, { excludePaths: await readRunSnapshotLinks(artifactsDir) }),
      analyzerCoverageGaps: await readAnalyzerCoverageGaps(artifactsDir, bundle),
      materialGaps: [...new Set([...(opts.pause ? [pauseReason] : []), ...sourceLimits,
        ...inaccessible.map(request => request.question + " " + request.why),
        ...supportResults.slice(0, ordinarySupportCount).flatMap((result, i) =>
          remainingSupplement(support[i]!, inspection.uncovered, acceptedTraces) ? result!.unresolved : []),
        ...inspection.uncovered.filter(region => comprehensive && (!focusedPaths || focusedPaths.includes(region.path)))
          .map(region => "Uninspected required range " + sourceRegionLabel(region)),
        ...coverageBlockers.filter(({ assignment }) => assignment.kind === "behavior"
          ? required.some(task => criticalGaps.some(gap => gap.startsWith("Unresolved " + task.id + ":")) &&
            splitPurposePaths(task).some(path => path.id === assignment.task.id))
          : inspection.uncovered.some(gap => assignment.regions.some(region => region.path === gap.path &&
            region.start_line <= gap.end_line && gap.start_line <= region.end_line))).map(coverageBlockerText),
        ...criticalGaps, ...decision.unresolved])],
      coverageGapPaths: inspection.uncovered.flatMap(region => !focusedPaths || focusedPaths.includes(region.path) ? [region.path] : []),
      ...(focusedPaths ? { coverageScopePaths: focusedPaths } : {}),
      requireSourceCoverage: comprehensive,
      otherInspectionRegions: [...extraInspections.flatMap(result => result!.inspected), ...checked], acceptedAt,
    });
    projected = { findings, inspection, projection };
  };
  for (;;) {
    const synthesis: FanoutLaneSpec = {
      ...lane(currentWire ? "lead_synthesis" : "synthesis", { snapshot, results: purposeDigest(results), priorDecisions, receipts, ...(reopenedDecision ? { reopenedDecision } : {}) }, currentWire ? "Lead report integration" : "Independent audit synthesis",
        (!challengeOptional ? "Optional claim challenges are disabled. Preserve any open disagreement and explain what would settle it instead of requesting another optional challenger.\n\n" : "") +
        "Return one decision record, not a report draft. Read the compact index first. Open the original bound reviews and frozen code on demand. Use exact (answer_id, finding_id) references. Include each issued dispute exactly once or request an independent check before deciding. If you find a concrete flaw in an undisputed lead defect, request a check with kind claim_challenge and that one claim as the member. Do not hold the claim on your own. Once the receipt returns, cite its exact check ID and follow the independent claim_disposition: reject means rejected, retain means confirmed (keep the original classification), unresolved stays unresolved. Do not infer a claim disposition from the wording or outcome of the auxiliary check question. For a decisive disposition, cite both the relevant original claim evidence and the independent evidence. Confirmed claims carry forward automatically unless held or merged with provenance. Do not discard distinct defects because they share a cause. The report is rendered from accepted decisions." + (currentWire ? " If an independent check returns narrow, use confirmed and cite that receipt: it supplies the exact retained claim and effect." : ""),
        PurposeSynthesisSchema, [
          ...(reopenedDecision ? [packet("reopened-synthesis.json",
            "Accepted integration with named open questions and unresolved claim IDs; preserve prior receipts, request a fresh check only for an unresolved claim with a different deciding source question, and settle only decision-changing questions",
            reopenedDecision)] : []),
          packet("synthesis-index.json", "Claims, disputes, coverage, and original evidence paths", { ...compact.index, issuedDisputes, purpose_trace_coverage: traceCoverage }),
          ...(receipts.length ? [packet("synthesis-checks.json", "Prior proposal and exact independent checks", { previous: priorDecisions.at(-1), receipts })] : []),
        ]),
      optionalContextPaths: [...compact.optionalContextPaths, ...checksPaths],
    };
    const decision = await read(synthesis, PurposeSynthesisSchema, validate);
    if (!decision) {
      return emit("synthesize findings and resolve evidence-backed relationships", [synthesis]);
    }
    synthesisRevisions.push(synthesis.semanticInputRevision!);
    if (!decision.checks.length) {
      const revision = synthesis.semanticInputRevision!;
      if (reopened.includes(revision) || (retryRequested && synthesisHasOpenWork(decision))) {
        if (!reopened.includes(revision)) {
          await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
            const live = (await readOptionalJsonFile<string[]>(synthesisRetryPath)) ?? [];
            if (purposeDigest(live) !== purposeDigest(reopened)) throw new Error("Synthesis retry advanced concurrently; resume with next-step.");
            reopened.push(revision);
            await assertOwnership();
            await writeJsonFile(synthesisRetryPath, reopened);
          });
          retryRequested = false;
        }
        if (projected) {
          provisionalBindings = [...bindings, ...(behavior ? [behaviorBinding] : []), ...supportCandidates.map(item => item.binding)];
          provisionalSubmissions = submissions;
          provisionalHolds = [...projected.projection.findingHolds];
          provisionalNarrowings = [...projected.projection.findingNarrowings];
          provisionalConsolidations = projected.projection.consolidations;
          provisionalSharedCauseGroups = projected.projection.sharedCauseGroups;
          provisionalGaps = [...(projected.findings.question_review.material_gaps ?? [])];
        }
        reopenedDecision = decision;
        reopenedClaims.push(...decision.disputes.filter(row => row.disposition === "unresolved").map(row => row.claim));
        priorDecisions.push(decision);
        continue;
      }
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
          (request.kind === "claim_challenge" ? " Independently decide the exact original claim and its consequence using original-claim.json. Answer the auxiliary source question in outcome, then separately set claim_disposition: retain if the original claim and consequence stand, reject only if contradicted by inspected source, unresolved when material evidence is missing. An inconclusive outcome requires unresolved. Do not infer the disposition from yes/no or established/refuted on the auxiliary question." + (currentWire ? " If only part survives, use narrow and include retained_claim, retained_consequence, severity and reason in narrowing. The severity must be justified by the retained effect and no higher than the original." : "") : " Omit claim_disposition for this ordinary check."),
          currentWire ? PurposeSynthesisCheckSchema : LegacySynthesisCheckSchema, [packet("check.json", "Exact decision-changing question and source regions", request),
            ...(request.kind === "claim_challenge" ? [packet("original-claim.json", "Exact original claim, consequence, and citations", boundClaims)] : []),
          ]), optionalContextPaths: compact.optionalContextPaths },
      };
    });
    const responses = await Promise.all(specs.map(({ id, spec, request }) => readSealed(spec, PurposeSynthesisCheckSchema, answer => {
      validatePurposeSynthesisCheck(answer, request, sources);
      if (request.kind !== "claim_challenge") return;
      const member = request.members[0]!;
      const original = submissions.find(row => row.submission_id === member.answer_id)!.answer.findings
        .find(finding => finding.finding_id === member.finding_id)!;
      projectIndependentClaimCheck({ id, request, answer }, original.severity);
    })));
    // Apply receipts that already landed even when their siblings or the next synthesis are unavailable.
    for (const [i, { id, request }] of specs.entries()) {
      const answer = responses[i];
      if (!answer || request.kind !== "claim_challenge") continue;
      const member = request.members[0]!;
      const original = submissions.find(row => row.submission_id === member.answer_id)!.answer.findings
        .find(finding => finding.finding_id === member.finding_id)!;
      const { hold, narrowing } = projectIndependentClaimCheck({ id, request, answer }, original.severity);
      provisionalHolds = provisionalHolds.filter(row =>
        row.answer_id !== member.answer_id || row.finding_id !== member.finding_id);
      if (hold) provisionalHolds.push(hold);
      if (narrowing) provisionalNarrowings.push(narrowing);
      // A reopened synthesis may revisit a member of an existing group. Keep the old
      // decision in the archive but don't present that group as accepted in a partial report.
      if (hold || narrowing) {
        const includes = (group: { sources: ReadonlyArray<{ answer_id: string; finding_id: string }> }) =>
          group.sources.some(ref => ref.answer_id === member.answer_id && ref.finding_id === member.finding_id);
        provisionalConsolidations = provisionalConsolidations?.filter(group => !includes(group));
        provisionalSharedCauseGroups = provisionalSharedCauseGroups?.filter(group => !includes(group));
      }
    }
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
  const classificationChanges = repairReceipts.flatMap(receipt => {
    const original = obligations.find(task => task.id === receipt.id);
    const replacement = repaired.get(receipt.id);
    return original && replacement && original.kind !== replacement.kind
      ? ["- " + receipt.id + " moved from " + original.kind + " to " + replacement.kind +
        " coverage: " + receipt.reason + " [" + receipt.evidence.map(sourceRegionLabel).join(", ") + "]"]
      : [];
  });
  const customResults = leadResults.flatMap((lead, i) => (lead!.custom_question_results ?? []).map(row =>
    "- " + canonicalPurposeLensId(plan.lenses[i]!.id) + " / " + row.question_key + " / " + row.part_id +
    " (" + row.status + "): " + row.outcome + (row.source_refs.length ? " [" + row.source_refs.map(ref =>
      ref.path + ":" + ref.start_line + "-" + ref.end_line).join(", ") + "]" : "")));
  const markdown = ["# " + basename(root) + " audit", "",
    renderPurposeSynthesis(final, findings, peerResult?.comparison ?? "", receipts),
    "## Evidence limits", "",
    ...(findings.question_review.completion === "incomplete" ? ["Partial audit: some in-scope evidence remains unresolved.", ""] : []),
    ...(findings.question_review.analyzer_coverage_gaps ?? []).map(gap => "- " + gap),
    ...(findings.question_review.material_gaps ?? []).map(gap => "- " + gap),
    (focused ? "Frozen evidence inventory: " : "Source coverage: ") + finalInspection.covered_lines + "/" + finalInspection.total_lines + " inspected lines (" +
      finalInspection.covered_bytes + "/" + finalInspection.total_bytes + " normalized UTF-8 bytes).", "",
    "Reviewer overlap: " + repeatedOwnerBytes(finalInspection) +
      " additional normalized UTF-8 bytes claimed across reviewers, including independent checks.", "",
    "Challenge policy: " + challengeMode + " (" + planChallenges.filter(item => item.selected).length +
      " plan review(s), " + challenges.length + "/" + plan.lenses.length + " lens reviews challenged).", "",
    ...traceLines("flow", "Critical flow coverage"),
    ...traceLines("module", "Off-flow purpose coverage"),
    ...(classificationChanges.length ? ["Coverage reclassifications (same obligation IDs):", ...classificationChanges, ""] : []),
    ...(repaired.size ? ["Trace coverage includes " + repaired.size +
      " source-backed mapping correction(s). The original planning diagram is preserved; the review archive records the corrections.", ""] : []),
    ...(customResults.length ? ["## Confirmed custom review questions", "", ...customResults, ""] : []),
    ...(map.evidence_limits?.length ? ["## Map evidence limits", "", ...map.evidence_limits.map(note => "- " + note), ""] : []),
  ].join("\n");
  const promoted = promotedAuditReportPath(artifactsDir);
  // Report and map custody both precede the native terminal cleanup/rollover.
  const mapText = purposeMermaid(map);
  const mapPath = join(dirname(promoted), "audit-purpose-" + hashContent(mapText, { length: 16 }) + ".mmd");
  const candidate_dispositions = submissions.flatMap(answer => answer.answer.findings.map(claim => {
    const identity = { answer_id: answer.submission_id, finding_id: claim.finding_id };
    const hold = findings.question_review.finding_holds?.find(row =>
      row.answer_id === identity.answer_id && row.finding_id === identity.finding_id);
    const narrow = findings.question_review.finding_narrowings?.find(row =>
      row.answer_id === identity.answer_id && row.finding_id === identity.finding_id);
    const row = findings.findings.find(finding => finding.question_review_sources?.some(source =>
      source.question_id === claim.question_id && source.revision_id === claim.revision_id && source.finding_id === claim.finding_id));
    const merge = final.relationships.find(relation => relation.kind === "same_defect" &&
      relation.members.some(member => member.answer_id === identity.answer_id && member.finding_id === identity.finding_id));
    return { ...identity, disposition: narrow ? "narrowed" : hold?.disposition ?? (row
      ? (row.question_review_sources!.length > 1 ? "merged" : "retained") : claim.kind === "lead" ? "unresolved" : "not_a_defect"),
      reason: narrow?.reason ?? hold?.reason ?? merge?.rationale ?? (row ? "Pinned source and linked observations support the retained effect." : "Not established as an actionable defect."),
      ...(row ? { final_finding_id: row.id } : {}) };
  }));
  const reviewArchive = { snapshot, map, plan, ...results,
    ...(repairReceipts.length ? { coverage_map_repairs: repairReceipts } : {}), candidate_dispositions, synthesis: {
    decision: final, priorDecisions, receipts, input_revisions: synthesisRevisions,
  }, final_inspection: finalInspection };
  const reviewPath = join(dirname(promoted), "audit-purpose-" + purposeDigest(reviewArchive).slice(0, 16) + ".json");
  if (findings.question_review.completion === "incomplete") {
    const files = await writePartial(markdown, findings);
    const partialArchive = join(purposeDir, "partial-review.json");
    const partialMap = join(purposeDir, "purpose-map.mmd");
    await writeJsonFile(partialArchive, { ...reviewArchive, residual: { ranges: residual.requiredRanges,
      behaviors: residual.unresolved, blockers: coverageBlockers } });
    const command = continuation();
    const retry = coverageBlockers.length ? continuation(true) : undefined;
    const retrySynthesis = synthesisHasOpenWork(final) ? continuation(false, true) : undefined;
    const openVerifiers = await Promise.all(supportCandidates
      .filter((_, i) => followupHolds[i]!.some(hold => hold.disposition === "unresolved"))
      .map(async ({ spec }) => {
        const binding = await readAuditReviewBinding(artifactsDir, spec.id);
        return { resultPath: submissionPath(spec), promptPath: binding?.promptPath,
          inputPaths: binding?.inputs.map(input => input.path) ?? [] };
      }));
    return {
      repoRoot: root, artifactsDir, runId: null, stepKind: "purpose_review", status: "blocked",
      prompt: "Present the partial audit report at " + toPromptPathToken(files.report) +
        ". State the remaining evidence and coverage obligations. Resume with: " + command +
        (retry ? "\nIf a named coverage blocker is cleared or a stalled check can take a different approach, reopen those obligations: " + retry : "") +
        (opts.pause && openVerifiers.length ? "\nResume the audit before dispatching corrections to unresolved targeted verifier results." :
        openVerifiers.length ? "\nIntegration cannot settle targeted verifier holds. When a new independent review supplies the missing evidence, " +
          "retain the prior verdict for reference, submit a bound correction, and resume with the ordinary command.\n" +
          openVerifiers.map(({ promptPath, resultPath }) => "- " +
            (promptPath ? "Review " + toPromptPathToken(promptPath) + "; correction: " + toPromptPathToken(resultPath) :
              "Binding unavailable for " + toPromptPathToken(resultPath) + "; recover its bound prompt before submitting a correction.")).join("\n") : "") +
        (retrySynthesis ? "\nIf a named synthesis gap can now be settled, reopen only integration: " + retrySynthesis : ""),
      stopCondition: (opts.pause ? pauseReason : "Partial audit: unresolved required evidence remains.") +
        " Preserve the frozen snapshot and accepted work.",
      allowedCommands: [command, ...(retry ? [retry] : []), ...(retrySynthesis ? [retrySynthesis] : [])], artifactPaths: { ...files, map: partialMap, purpose_archive: partialArchive },
      access: { read_paths: [files.report, files.findings, partialMap, partialArchive,
        ...(openVerifiers.some(item => item.promptPath) ? [sourceRoot] : []),
        ...openVerifiers.flatMap(({ resultPath, promptPath, inputPaths }) =>
          promptPath ? [promptPath, resultPath, ...inputPaths] : [resultPath])],
        write_paths: opts.pause ? [] : openVerifiers.filter(item => item.promptPath).map(item => item.resultPath) },
      progress: { summary: "Partial audit, with exact remaining evidence listed in the report", pending_packets: 0 },
    };
  }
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
