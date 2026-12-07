import { deriveIntentEquivalenceStatus, validateIntentVerdictBinding, type IntentEquivalenceVerdictSubmission } from "../orchestrator/intentEquivalenceExecutor.js";
import { reportPublicationReceiptPath, withReportPublicationHold } from "../io/reportPublication.js";
import type { AssertLockOwnership } from "../../shared/io/fileLock.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
import { assertOutsideAuthoritativeGuards, withExclusiveLifecycle } from "../../shared/io/processFileMutex.js";
import { QuestionAuditFindingsReportSchema } from "../../shared/types/questionReviewReport.js";
import { analyzerCalibrationRequest, currentAnalyzerCalibration, CODEBASE_MEMORY, type AnalyzerCalibrationRequest } from "../orchestrator/analyzerCalibration.js";
import { analyzerRuntimeOverrides, analyzerSelectionRequest, currentAnalyzerSelection, type AnalyzerSelectionRequest } from "../orchestrator/analyzerSelection.js";
import { nextStepCommand } from "./prompts.js";
import { autoFixSkippedWithoutGrant } from "../orchestrator/autoFixExecutor.js";
import { assertNoPendingFoldReceipt, hasPendingFoldReceipt } from "../io/foldReceiptPath.js";
import { assertQualifiedReviewObligation, assertQualifiedReviewStillCurrent, deriveQuestionCycleUnlocked } from "./questionReviewCycle.js";
import { publishAuditEvidenceGraph, publishAuditQuestionWorkload } from "./dispatch/hostHandoff.js";
import type { SpawnDeadline } from "../../shared/tooling/exec.js";
import { readAuditReviewBinding } from "./auditReviewBindings.js";
import { designReviewInputRevision } from "../orchestrator/designReviewProjection.js";
import { decodeAuditReviewSubmission, readAuditReviewSubmission, currentAuditReviewInputRevision, auditLaneReviewRequirement, type CurrentReviewInputRevision } from "./reviewSubmission.js";
/**
 * Extracted helpers for the next-step command.
 *
 * Splitting these out of nextStepCommand.ts reduces that file to just the
 * top-level cmdNextStep dispatcher, keeping each module focused on a single
 * concern.
 */

import { AnalyzerRunConsentDecisionSchema, readRunConsentUnlocked, updateRunConsentUnlocked } from "../../shared/analyzerRunConsent.js";
import { lstat, mkdir, readFile, rm, unlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import {
  advance,
  auditFindingsPath,
  promotedAuditFindingsPath,
  ANALYZER_SETTINGS,
  describeStoppedFold,
  RunLogger,
  hashContent,
  isFileMissingError,
  isJsonParseError,
  isRecord,
  readJsonFile,
  readSubmissionIngestHistory,
  readTrailingSubmissionRefusals,
  persistAnalyzerSettings,
  writeJsonFile,
  writeTextFile,
  type ObligationDef,
  type ObligationOutcome,
} from "audit-tools/shared";
import type {
  AnalyzerSetting,
  CriticalFlowFallbackResult,
  GraphEdge,
  SynthesisNarrative,
} from "audit-tools/shared";
import {
  type ArtifactBundle,
  loadArtifactBundle,
  promoteFinalAuditReport,
  hasCurrentQuestionReport,
  hasWorkingQuestionReportMarker,
  isWorkingDirFullyPromoted,
} from "../io/artifacts.js";
import { acquiringSnapshotPath, ensureRunSourceRoot, lookupRunSince, readRunSourceRoot, removeRunSnapshot, resolveRunSince, runSnapshotPath } from "../io/runSnapshot.js";
import { markRunEnded } from "../io/rollover.js";
import { readQuestionReviewRunId } from "./questionReviewSession.js";
import {
  auditReportPath,
  groundDesignFindings,
  hostScratchDir,
  laneAssetsDir,
  promotedAuditReportPath,
} from "audit-tools/shared";
import type {
  CharterKind,
  CharterLaneSubmission,
  CharterExtractionMerged,
} from "audit-tools/shared";
import { charterExtractionKindsForCeiling } from "./charterExtractionPrompt.js";
import { archiveCharterPackets } from "../orchestrator/charterPacketArchive.js";
import {
  LANE_SUBMISSION_SCHEMAS,
  describeZodIssues,
  charterLaneSchema,
  describeSubmissionShapeMismatch,
  parseSubmissionArrayItems,
  unwrapSubmissionArray,
} from "./laneValidators.js";
import type { ZodError, ZodTypeAny } from "zod";
import type { AuditState } from "../types/auditState.js";
import type { Finding } from "../types.js";
import type {
  DesignAssessment,
  RejectedDesignReviewSubmission,
} from "../types/designAssessment.js";
import {
  ConceptualJudgeSubmissionSchema,
  buildConceptualReviewAdjudication,
  deriveConceptualVerificationStatus,
  loadConceptualPerspectiveFindings,
  MalformedConceptualPerspectivesError,
  readConceptualReviewRoundManifest,
  SubmittedDesignFindingSchema,
  suppliedToolVerdictIssue,
  type ConceptualReviewAdjudication,
} from "../types/conceptualAdjudication.js";
import {
  engineMaxTransitions,
  findExecutorFailure,
  runSingleAdvanceStep,
  startAdvanceHeartbeat,
  MAX_DRAIN_STEPS,
  type AdvanceAuditResult,
  type AdvanceHeartbeat,
} from "../orchestrator/advance.js";
import type { ScopeIndexMemo } from "../orchestrator/scopeIndexBaseline.js";
import {
  buildDesignReviewSnapshot,
  isDesignReviewStale,
  type DesignReviewPass,
} from "../orchestrator/designReviewSnapshot.js";
import {
  computeStaleArtifacts,
  emitStalenessRecord,
  isMetadataMigrationStaleness,
  resetStalenessDedup,
} from "../orchestrator/staleness.js";
import {
  commitFold,
  createFoldTransaction,
  markSubmissionApplied,
  describeQuarantineLocation,
  quarantineLocationPhrase,
  quarantineSubmissionFile,
  quarantineSurvivalNote,
  recoverFoldReceipt,
  recoverStagedSubmissions,
  stageLaneSubmission,
  type FoldTransaction,
} from "./foldTransaction.js";
import {
  charterClarificationOmits,
  charterComparisonOmits,
  charterFidelityOmits,
  charterExtractionOmits, usePurposeHandoff,
  intentEquivalenceOmits,
  synthesisNarrativeOmits,
  systemicChallengeOmits,
} from "../orchestrator/obligationPolicy.js";
import { computeArtifactMetadata, computeArtifactStateSignature } from "../orchestrator/artifactMetadata.js";
import {
  decideNextStep,
  PRIORITY,
} from "../orchestrator/nextStep.js";
import { ceilingRequestsCharters, resolveCharterCeiling } from "../orchestrator/charterExtractionExecutor.js";
import { systemicChallengeSchemaForBundle } from "../orchestrator/systemicChallengeExecutor.js";
import { deriveObligationState } from "../orchestrator/obligationDerive.js";
import { deriveAuditState } from "../orchestrator/state.js";
import { checkFileIntegrity } from "../orchestrator/fileIntegrity.js";
import type { EdgeReasonRewrite } from "../orchestrator/edgeReasoning.js";
import {
  graphEnrichmentUnresolvedAnalyzers,
  graphEnrichmentLowConfidenceEdges,
  pendingAnalyzerConsent,
} from "../orchestrator/hostInputPause.js";
import type { AnalyzerPlanEntry } from "../extractors/analyzers/types.js";
import type { ExternalAnalyzerCandidate } from "audit-tools/shared";
import { runAuditStepUnlocked } from "./auditStep.js";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import { runExternalAnalyzerAcquisitionExecutor, type ExternalAcquisitionAdvanceOptions } from "../orchestrator/acquisitionExecutor.js";
import {
  writeHandoffOnly,
} from "./reviewRun.js";
import { reviewSourceScope } from "../orchestrator/questionPlanning.js";
import { errorMessage } from "../../shared/io/json.js";
import {
  buildCharterPacketManifest,
  carriedCharterLane,
  charterPacketReadSet,
  materializeCharterPacket,
  type MaterializedCharterPacket,
} from "../orchestrator/charterPackets.js";
import {
  CHARTER_EXTRACTION_MERGED_FILENAME,
  AUDIT_GATE_SUBMISSION_SCOPE,
  GATE_LANES,
  charterExtractionCoverageFilename,
  charterExtractionLane,
  charterExtractionPacketFilename,
  closeDispatchedLaneOutcomes,
  conceptualDeliveryObservationId,
  laneSubmissionPath,
  laneSubmissionId,
  recordLaneOutcome,
  systemicChallengeLane,
} from "./laneSubmissions.js";

// ── Gate submission helper ────────────────────────────────────────────────────

/**
 * One poll attempt over a lane's bound submission path. Every gate that
 * consumes host/worker submissions narrows on `status`, so a malformed lane can
 * never hard-fail the whole next-step call (the 2026-08-06 design-review loss:
 * a SyntaxError thrown out of one lane destroyed the sibling lane's consumed,
 * not-yet-persisted results).
 */
export type SubmissionConsumeAttempt<T> =
  | { status: "ok"; value: T; path: string; contentHash?: string }
  | { status: "absent" }
  | { status: "malformed"; path: string; reason: string; issueCode?: "submission_malformed" | "submission_contract_invalid" };

/**
 * Read a lane's submission from the TOOL-COMPUTED path its emission bound —
 * never a name a host could type. `ok` when the file exists and parses;
 * `absent` on ENOENT-family errors; `malformed` when the file exists but is not
 * JSON — submitted content is the CALLER's to quarantine, never an
 * infrastructure failure. All other IO errors re-throw unchanged.
 *
 * With a fold transaction the submission is STAGED first — renamed into
 * `submission-staging/` before anything parses it (CX-02 landing 3), so a
 * crash mid-consumption is recoverable and `path` names the STAGED file: the
 * quarantine helpers move it from there, and `markSubmissionApplied` (never a
 * direct unlink) schedules its commit-time deletion. Without a transaction the
 * read is a pure probe of the bound path — nothing moves.
 */
export async function tryConsumeSubmission<T>(
  artifactsDir: string,
  lane: string,
  tx?: FoldTransaction,
  currentInputRevision?: CurrentReviewInputRevision,
): Promise<SubmissionConsumeAttempt<T>> {
  if (tx) {
    const stagedResult = await stageLaneSubmission(tx, artifactsDir, lane);
    if (stagedResult.status === "absent") return { status: "absent" };
    const { stagingPath, contentHash } = stagedResult.staged;
    try {
      const raw = await readJsonFile<unknown>(stagingPath);
      const decoded = await decodeAuditReviewSubmission(artifactsDir, lane, raw, currentInputRevision);
      if (lane === GATE_LANES.design_review_conceptual) {
        // A refusal can be attributed only if its envelope names the current
        // authoritative binding. Do not infer it from the reused result path.
        const requirement = auditLaneReviewRequirement(lane);
        let digest = decoded.ok ? decoded.prompt_sha256 : undefined;
        if (!decoded.ok && isRecord(raw) && raw.contract_version === "review-submission/v1" && typeof raw.prompt_sha256 === "string") {
          // Additional bookkeeping must not interfere with the refusal itself.
          const binding = await readAuditReviewBinding(artifactsDir, lane).catch(() => undefined);
          if (binding?.requirement === requirement && raw.prompt_sha256 === binding.promptSha256) digest = binding.promptSha256;
        }
        if (digest !== undefined) stagedResult.staged.deliveryObservationId = await conceptualDeliveryObservationId(artifactsDir, digest, requirement);
      }
      if (!decoded.ok) return { status: "malformed", path: stagingPath, reason: decoded.issue, issueCode: "submission_contract_invalid" };
      return { status: "ok", value: decoded.result as T, path: stagingPath, contentHash };
    } catch (error) {
      if (isJsonParseError(error)) {
        return { status: "malformed", path: stagingPath, reason: error.message };
      }
      throw error;
    }
  }
  const filePath = laneSubmissionPath(artifactsDir, lane);
  try {
    const decoded = await decodeAuditReviewSubmission(artifactsDir, lane, await readJsonFile<unknown>(filePath), currentInputRevision);
    if (!decoded.ok) return { status: "malformed", path: filePath, reason: decoded.issue, issueCode: "submission_contract_invalid" };
    return { status: "ok", value: decoded.result as T, path: filePath };
  } catch (error) {
    if (isFileMissingError(error)) return { status: "absent" };
    if (isJsonParseError(error)) {
      return { status: "malformed", path: filePath, reason: error.message };
    }
    throw error;
  }
}

// ── Parameters type shared across all nextStep helpers ──────────────────────

export type NextStepParams = {
  /** The LIVE repository root: identity only (consent, policy, handoff, re-issued commands). */
  root: string;
  /**
   * The run's frozen snapshot root (`src/audit/io/runSnapshot.ts`), set by the
   * fold under its hold before any other work. Every CONTENT read and
   * repo-local spawn of the fold uses it, through {@link requireSourceRoot}.
   */
  sourceRoot?: string;
  artifactsDir: string;
  selfCliPath: string;
  timeoutMs: number;
  /** One absolute invocation budget; never reset at a fold dispatch. */
  deadline?: SpawnDeadline;
  narrativeEnabled?: boolean;
  analyzers?: Record<string, AnalyzerSetting>;
  graphLlmEdgeReasoning?: boolean;
  /**
   * External-analyzer acquisition gate (Slice D). Set by the real CLI next-step
   * path (`enabled:true` + global-`fetch` adapter); left unset by tests so the
   * acquisition executor stays a hermetic empty-marker no-op.
   */
  externalAcquisition?: ExternalAcquisitionAdvanceOptions;
  autoFix?: { enabled?: boolean; dryRun?: boolean };
  since?: string;
  /**
   * The FOLD's git-index probe cache (see `ScopeIndexMemo`), created once by
   * `runDeterministicForNextStep` and read by every git probe the fold makes.
   *
   * It rides `NextStepParams` rather than the fold's `AuditNextStepCtx` because
   * the submission-polling gate handlers (`handleCriticalFlowFallbackBranch` and
   * its four siblings) reach `runAuditStepUnlocked` through the `params` they
   * are handed, with no ctx in scope — so a memo kept only on the ctx left those
   * dispatches probing with none, which is one extra `git` spawn per consumed
   * submission. `params` is the one channel every dispatch path already shares.
   * Undefined for a caller that is not a fold: the probes then simply re-run.
   */
  scopeIndexMemo?: ScopeIndexMemo;
};

/**
 * The fold's source root. Throws when read before the fold resolved the run's
 * snapshot: a content read against the LIVE root would silently break the
 * frozen-input property, so there is no fallback.
 */
export function requireSourceRoot(params: Pick<NextStepParams, "sourceRoot">): string {
  if (params.sourceRoot === undefined) {
    throw new Error("next-step: a content read ran before the run's snapshot was resolved");
  }
  return params.sourceRoot;
}

type ResumeStepResult = {
  kind: "resume";
  state: AuditState;
  bundle: ArtifactBundle;
  reason: string;
  command: string;
  workingReportPath?: string;
};

export type TerminalStepResult =
  | { kind: "complete"; state: AuditState; bundle: ArtifactBundle; finalReportPath: string }
  | { kind: "blocked"; state: AuditState; bundle: ArtifactBundle; reason: string }
  | ResumeStepResult;

/**
 * A guard's in-fold verdict that the fold must END at a terminal — carried out
 * of the engine as an emit and CONVERTED to the real terminal step by the fold
 * driver AFTER the single core commit and outside the hold. The conversion
 * cannot happen in-fold: `buildTerminalStep` can promote the final report,
 * and promotion DELETES artifactsDir — under the fold's own hold that would
 * destroy the lock it holds and the tree its commit is about to write.
 */
export interface TerminalFoldIntent {
  kind: "terminal_intent";
  bundle: ArtifactBundle;
  state: AuditState;
  reason: string;
}

/**
 * The host-actionable outcome of one `next-step` deterministic fold — the
 * discriminated union `runDeterministicForNextStep` returns and `cmdNextStep`
 * renders (one branch per kind). Each audit `ObligationDef.execute` returns this
 * inside an `emit` outcome (or a `transition` carrying the reloaded bundle when
 * the fold continues).
 */
/**
 * The fold's carried advisories, as prompt lines, for an emitted step whose own
 * kind has no advisory CHANNEL (see {@link NextStepResult.advisoryNotice}).
 */
export interface CarriedAdvisoryNotice {
  readonly advisoryNotice: readonly string[];
}

type QuestionReviewStep = { kind: "question_review"; state: AuditState; bundle: ArtifactBundle; runId: string; workloadPath: string; routingPath: string; graphIndexFailed?: boolean; pendingCount: number; rejectedCount: number; rejections: readonly { assignmentId: string; guidance: string }[] };

export type NextStepResult = (
  | QuestionReviewStep
  | { kind: "design_review_parallel"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "design_review_contract"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "design_review_conceptual"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "charter_extraction"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "charter_comparison"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "charter_fidelity"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "charter_clarification"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "systemic_challenge"; state: AuditState; bundle: ArtifactBundle; questionReview?: QuestionReviewStep }
  | { kind: "confirm_intent"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "intent_equivalence"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "analyzer_install"; state: AuditState; bundle: ArtifactBundle; unresolved: AnalyzerPlanEntry[] }
  | { kind: "analyzer_calibration"; state: AuditState; bundle: ArtifactBundle; request: AnalyzerCalibrationRequest }
  | { kind: "analyzer_selection"; state: AuditState; bundle: ArtifactBundle; request: AnalyzerSelectionRequest }
  | { kind: "analyzer_consent"; state: AuditState; bundle: ArtifactBundle; pending: ExternalAnalyzerCandidate[] }
  | { kind: "edge_reasoning"; state: AuditState; bundle: ArtifactBundle; candidates: GraphEdge[] }
  | { kind: "critical_flow_fallback"; state: AuditState; bundle: ArtifactBundle }
  | { kind: "synthesis_narrative"; state: AuditState; bundle: ArtifactBundle }
  | TerminalStepResult
) &
  /**
   * Advisories an EARLIER fold iteration carried, rendered as prompt lines.
   *
   * Present only when the fold drained a non-empty carry onto a step kind that
   * has no advisory channel of its own — the semantic-review step carries
   * ingestIssues/validationWarnings as DATA, and every other kind states
   * this instead. OPTIONAL and shared by every variant, so the single drain
   * point (the fold's emission boundary) can attach it to whichever step the
   * drain produced.
   */
  Partial<CarriedAdvisoryNotice>;

/**
 * Finalization thrashing tolerance (ARC-b8fed771 / the finalization-cycle guard).
 * The deterministic fold may legitimately revisit a prior artifact state a bounded
 * number of times (e.g. a runtime_validation <-> synthesis ping-pong, or
 * filesystem-retry revision churn) before the canonical report is rendered; only
 * outrunning distinct states by THIS many revisits is a non-converging cycle. Kept
 * a single named constant — never inline the literal (HANDOFF approach-B mandate:
 * no magic numbers).
 */
export const FINALIZATION_CYCLE_TOLERANCE = 16;

// ── Extracted helpers ─────────────────────────────────────────────────────────

/** Promote current deliverables, preserving captured diagnostics before cleanup.
 * Development reflection belongs to the repository's sprint closeout, not the
 * target repository's audit completion contract.
 */
export async function promoteCompletedReport(
  root: string, artifactsDir: string, assertTreeOwnership: AssertLockOwnership,
): Promise<string> {
  const inPlacePath = auditReportPath(artifactsDir);
  const promotedPath = promotedAuditReportPath(artifactsDir);
  const witness = async () => Promise.all([
    inPlacePath, promotedPath, auditFindingsPath(artifactsDir), promotedAuditFindingsPath(artifactsDir),
    reportPublicationReceiptPath(artifactsDir),
    runSnapshotPath(artifactsDir), acquiringSnapshotPath(artifactsDir), join(artifactsDir, "audit_state.json"),
  ].map(path => readFile(path).then(bytes => hashContent(bytes)).catch(error => {
    if (!isFileMissingError(error)) throw error;
    return undefined;
  })));
  const before = await withReportPublicationHold(artifactsDir, async assertDestination => {
    const assertOwnership = async () => { await assertTreeOwnership(); await assertDestination(); };
    await assertOwnership();
    if (await hasPendingFoldReceipt(artifactsDir) || !(await hasCurrentQuestionReport(artifactsDir))) return undefined;
    if (!await isWorkingDirFullyPromoted(artifactsDir)) {
      const result = await promoteFinalAuditReport({ artifactsDir }, { assertPublicationOwnership: assertOwnership });
      if (!result.archived) return undefined;
    }
    return witness();
  });
  if (!before) return inPlacePath;
  // Do not hold destination ownership while acquiring lifecycle ownership.
  // A sibling can publish in that interval, so confirm the exact receipt and
  // archive again before releasing this run's snapshot and scratch evidence.
  return withExclusiveLifecycle(hold => withReportPublicationHold(artifactsDir, async assertDestination => {
    const assertOwnership = async () => { await assertTreeOwnership(); await assertDestination(); };
    await assertOwnership();
    await assertOutsideAuthoritativeGuards(artifactsDir);
    if (await hasPendingFoldReceipt(artifactsDir) || !await isWorkingDirFullyPromoted(artifactsDir) ||
        JSON.stringify(await witness()) !== JSON.stringify(before)) return inPlacePath;
    await assertOutsideAuthoritativeGuards(hostScratchDir(artifactsDir, AUDIT_GATE_SUBMISSION_SCOPE));
    await assertOwnership();
    // Commit terminal replay before dropping the source it would otherwise
    // reacquire. The verified publication, not snapshot removal, ends the run.
    await markRunEnded(artifactsDir);
    await assertOwnership();
    for (const problem of await removeRunSnapshot(artifactsDir, root, hold)) {
      process.stderr.write("[audit-code] run snapshot cleanup: " + problem + "\n");
    }
    await assertOwnership();
    await removeCompletedHostScratch(artifactsDir);
    return promotedPath;
  }));
}

/** Terminal promotion holds the artifact-tree lock. Remove only the scope we
 * supplied to the host, not the scratch parent, lane evidence or ledgers. */
async function removeCompletedHostScratch(artifactsDir: string): Promise<void> {
  const scratch = hostScratchDir(artifactsDir, AUDIT_GATE_SUBMISSION_SCOPE);
  try {
    // Never traverse a symlink/junction at the scratch parent. A non-directory
    // at the exact scope is not a scratch tree we created either.
    if (!(await lstat(dirname(scratch))).isDirectory() || !(await lstat(scratch)).isDirectory()) return;
    await rm(scratch, { recursive: true, force: true, maxRetries: 2 });
  } catch (error) {
    if (!isFileMissingError(error)) {
      process.stderr.write(`[audit-code] retained host scratch after completion: ${scratch} (${String(error)})\n`);
    }
  }
}

async function resumeStep(
  { root, artifactsDir }: Pick<NextStepParams, "root" | "artifactsDir">,
  bundle: ArtifactBundle,
  state: AuditState,
  reason: string,
  workingReportPath?: string,
): Promise<ResumeStepResult> {
  const command = nextStepCommand(root, artifactsDir);
  await writeHandoffOnly({
    root, artifactsDir, bundle, audit_state: state,
    progress_summary: reason, stop: { kind: "paused", command },
  });
  return { kind: "resume", state, bundle, reason, command, workingReportPath };
}

/**
 * Build the terminal step for a deterministic fold that has stopped advancing
 * (no actionable obligation, or a cycle guard fired). A rendered report is the
 * deliverable: if synthesis already produced one — or the state is formally
 * complete — present it instead of reporting the stopped fold as a bare
 * "blocked" failure. A completed audit must never surface as blocked just
 * because finalization kept churning (e.g. a runtime_validation <-> synthesis
 * ping-pong, or revision churn from filesystem retries) after the report was
 * written. With no report yet, the stop is a genuine block.
 */
export async function buildTerminalStep(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir">,
  bundle: ArtifactBundle,
  state: AuditState,
  blockedReason: string,
): Promise<TerminalStepResult> {
  const reportRendered =
    state.status === "complete" || Boolean(bundle.audit_report);
  const persist = (reason: string, kind: "blocked" | "complete", retry = false) => writeHandoffOnly({
    root: params.root, artifactsDir: params.artifactsDir, bundle, audit_state: state,
    progress_summary: reason,
    stop: { kind, ...(retry ? { command: nextStepCommand(params.root, params.artifactsDir) } : {}) },
  });
  const parsedReport = bundle.review_plan && QuestionAuditFindingsReportSchema.safeParse(bundle.audit_findings);
  const fileCoverage = parsedReport && parsedReport.success ? parsedReport.data.question_review.file_coverage : undefined;
  if (fileCoverage?.gaps.length && reportRendered) {
    const reason = `Incomplete file inspection: ${fileCoverage.inspected_count} of ${fileCoverage.admitted_count} admitted files. ` +
      `See the exact gaps in the working report at ${auditReportPath(params.artifactsDir)}. Reopen inconclusive packets after restoring access.`;
    const blocked = { ...state, status: "blocked" as const };
    await writeHandoffOnly({ root: params.root, artifactsDir: params.artifactsDir, bundle, audit_state: blocked,
      progress_summary: reason, stop: { kind: "blocked" } });
    return { kind: "blocked", state: blocked, bundle, reason };
  }
  if (!reportRendered) {
    await persist(blockedReason, "blocked");
    return { kind: "blocked", state, bundle, reason: blockedReason };
  }
  const { questionRun, finalReportPath } = await withArtifactTreeHold(params.artifactsDir, undefined, async assertOwnership => {
    await assertNoPendingFoldReceipt(params.artifactsDir);
    const questionRun = bundle.review_plan !== undefined ||
      Boolean(await readQuestionReviewRunId(params.artifactsDir, { includeEnded: true })) ||
      await hasWorkingQuestionReportMarker(params.artifactsDir);
    return { questionRun, finalReportPath: await promoteCompletedReport(params.root, params.artifactsDir, assertOwnership) };
  });
  if (finalReportPath === auditReportPath(params.artifactsDir)) {
    if (questionRun) {
      const reason = "The current question report and its custody records could not be verified and promoted. Restore the matching question plan, accepted answers and report or resolve the reported archive issue, then run next-step again. The working audit was kept.";
      await persist(reason, "blocked", true);
      return { kind: "blocked", state, bundle, reason };
    }
    const reason = "Final report delivery is pending. Resolve the reported promotion or archive issue before retrying. The working audit was kept.";
    // Synthesis is complete internally; delivery is not. Keep the persisted
    // audit state for retry, but do not publish a completed handoff.
    return resumeStep(params, bundle, { ...state, status: "active" }, reason, finalReportPath);
  }
  try {
    await persist(state.status === "complete" ? "Audit report is ready." : `Audit report already rendered; ending run. ${blockedReason}`, "complete");
  } catch (error) {
    // Promotion is already committed. Failing an advisory sidecar must not
    // hide this report and turn the next invocation into an implicit rollover.
    process.stderr.write(`[audit-code] report is ready; operator handoff could not be written: ${String(error)}\n`);
  }
  return {
    kind: "complete",
    state,
    bundle,
    finalReportPath,
  };
}

type AnalyzerConsentBranchResult =
  | { action: "continue" }
  | { action: "return"; result: { kind: "analyzer_consent"; state: AuditState; bundle: ArtifactBundle; pending: ExternalAnalyzerCandidate[] } }
  | { action: "fallthrough" };

/** Fold the run's recorded consent decisions into the in-flight acquisition options. */
function applyRunConsent(
  options: ExternalAcquisitionAdvanceOptions,
  consent: Awaited<ReturnType<typeof readRunConsentUnlocked>>,
): void {
  options.analyzerConsent = Object.fromEntries(
    Object.entries(consent.decisions)
      .filter(([, value]) => value === "declined")
      .map(([id]) => [id, "declined" as const]),
  );
  const granted = Object.entries(consent.decisions).filter(([, value]) => value !== "declined").map(([id]) => id);
  const existingOnlyTools = Object.entries(consent.decisions).filter(([, value]) => value === "granted_existing").map(([id]) => id);
  options.consentToken = granted.length ? { value: consent.run_id, tools: granted, existingOnlyTools } : undefined;
}

/**
 * Item B (consent surfacing) — the acquisition obligation's fold branch,
 * mirroring the analyzer-install consent fold exactly:
 *   - nothing pending (acquisition off / this run's scoped grant covers every
 *     applicable candidate / all decided) → run the deterministic acquisition
 *     executor (`fallthrough`);
 *   - a decisions submission arrived on the `analyzer_consent` lane
 *     (`{ "<id>": "granted" | "granted_existing" | "declined" }`) → persist the decisions into
 *     session config (decisions durable, tokens never), fold them into the
 *     in-flight acquisition options, and re-scan (`continue`);
 *   - otherwise → emit the ONE batched operator-interactive offer step
 *     (`return`), so applicable consent-gated candidates are never silently
 *     skipped (the silent-fail-closed defect this program exists to fix).
 */
export async function handleAnalyzerConsentBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "externalAcquisition">,
  bundle: ArtifactBundle,
  state: AuditState,
  analyzersRef: { value: Record<string, AnalyzerSetting> | undefined },
  tx: FoldTransaction,
): Promise<AnalyzerConsentBranchResult> {
  const pending = pendingAnalyzerConsent({
    root: requireSourceRoot(params),
    analyzers: analyzersRef.value,
    externalAcquisition: params.externalAcquisition,
  });
  if (pending.length === 0) return { action: "fallthrough" };
  const incoming = await consumeEnumMapSubmission(
    params.artifactsDir,
    GATE_LANES.analyzer_consent,
    ANALYZER_CONSENT_VALUES,
    tx,
  );
  if (incoming.status === "quarantined") {
    return { action: "continue" };
  }
  if (incoming.status === "ok") {
    // Both answers survive process boundaries only within this working audit.
    // The artifact-tree lock covers this write and staged-submission replay.
    const consent = await updateRunConsentUnlocked(params.root, params.artifactsDir, incoming.values);
    if (params.externalAcquisition) applyRunConsent(params.externalAcquisition, consent);
    markSubmissionApplied(
      tx,
      incoming.path,
      incoming.ignored.length > 0
        ? describeIgnoredKeys(incoming.ignored, ANALYZER_CONSENT_VALUES)
        : undefined,
    );
    return { action: "continue" };
  }
  return { action: "return", result: { kind: "analyzer_consent", state, bundle, pending } };
}

type GraphEnrichmentBranchResult =
  | {
      /** A submission was consumed; keep folding on the carried bundle. */
      action: "continue";
      bundle: ArtifactBundle;
    }
  | { action: "return"; result: { kind: "analyzer_install"; state: AuditState; bundle: ArtifactBundle; unresolved: AnalyzerPlanEntry[] } }
  | { action: "return"; result: { kind: "edge_reasoning"; state: AuditState; bundle: ArtifactBundle; candidates: GraphEdge[] } }
  | { action: "fallthrough" };

/**
 * Handle the `graph_enrichment_executor` submission-polling block.
 * Checks for pending analyzer install decisions and edge-reasoning results.
 * Returns an action object:
 *   - `continue`    → caller should keep folding (already consumed a submission).
 *   - `return`      → caller should emit the embedded result to cmdNextStep.
 *   - `fallthrough` → nothing submitted; run the deterministic executor.
 */
export async function handleGraphEnrichmentBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "graphLlmEdgeReasoning" | "since">,
  bundle: ArtifactBundle,
  state: AuditState,
  analyzersRef: { value: Record<string, AnalyzerSetting> | undefined },
  tx: FoldTransaction,
  deps: {
    /**
     * The LOCK-FREE forced-apply primitive. The fold holds the artifact-tree
     * lock for its whole drain, so the injected runner (and its default) must
     * never acquire it — the locking `runAuditStep` is banned from this module.
     */
    runStep?: typeof runAuditStepUnlocked;
    /**
     * Injectable so the analyzer-decisions branch is testable at all. The real
     * resolution asks the MACHINE which analyzers are installed, so a fixture
     * that needs `unresolved.length > 0` would pass or fail depending on the box
     * it runs on — a suite verdict must not depend on that. Same shape as the
     * final gate's injected runner: absent on every production call, where the
     * behavior is byte-identical to calling the real resolver directly.
     */
    unresolvedAnalyzers?: typeof graphEnrichmentUnresolvedAnalyzers;
  } = {},
): Promise<GraphEnrichmentBranchResult> {
  const runStep = deps.runStep ?? runAuditStepUnlocked;
  // Fold-level pause detection is single-sourced in `hostInputPause` so the
  // plan draw's classifier (`obligationPolicy.ts`) and this fold agree EXACTLY
  // on when the analyzer-install consent / edge-reasoning turns are owed.
  const pauseInputs = {
    root: requireSourceRoot(params),
    analyzers: analyzersRef.value,
    graphLlmEdgeReasoning: params.graphLlmEdgeReasoning,
  };
  const unresolved = (deps.unresolvedAnalyzers ?? graphEnrichmentUnresolvedAnalyzers)(
    bundle,
    pauseInputs,
  );
  if (unresolved.length > 0) {
    const incoming = await consumeEnumMapSubmission<AnalyzerSetting>(
      params.artifactsDir,
      GATE_LANES.analyzer_decisions,
      ANALYZER_SETTING_VALUES,
      tx,
    );
    if (incoming.status === "quarantined") {
      // A non-object top-level value used to be neither merged, deleted, nor
      // diagnosed — the file lingered at its bound path and the analyzer_install
      // step re-emitted silently forever. Quarantined + diagnosed instead.
      return { action: "continue", bundle };
    }
    if (incoming.status === "ok") {
      const merged = await persistAnalyzerSettings(params.root, incoming.values);
      analyzersRef.value = merged.analyzers;
      markSubmissionApplied(
        tx,
        incoming.path,
        incoming.ignored.length > 0
          ? describeIgnoredKeys(incoming.ignored, ANALYZER_SETTING_VALUES)
          : undefined,
      );
      return { action: "continue", bundle };
    }
    return { action: "return", result: { kind: "analyzer_install", state, bundle, unresolved } };
  }

  // Phase 4B — optional edge-reasoning producing turn. Once analyzer installs
  // are resolved, if the flag is on and the floor carries low-confidence
  // (< 0.65) edges, emit one bounded host turn (a separate-context lane or a single
  // host step) to produce reason rewrites, then re-run. The enrichment
  // executor applies the host-supplied rewrites in the SAME advanceAudit call
  // that merges analyzer edges and writes analyzer_capability, so graph_bundle
  // and its marker stay revision-consistent (no staleness loop). Flag off or
  // no candidates → fall through and run the executor with no rewrites.
  {
    const candidates = graphEnrichmentLowConfidenceEdges(bundle, pauseInputs);
    if (candidates.length > 0) {
      const edgeReasoningIncoming = await tryConsumeSubmission<unknown>(
        params.artifactsDir,
        GATE_LANES.edge_reasoning,
        tx,
      );
      if (edgeReasoningIncoming.status === "malformed") {
        const quarantine = await quarantineSubmissionFile(
          params.artifactsDir,
          edgeReasoningIncoming.path,
          GATE_LANES.edge_reasoning,
        );
        await recordEdgeReasoningRejection(params.artifactsDir, {
          lane: GATE_LANES.edge_reasoning,
          quarantine_path: quarantine.quarantinePath,
          reason: edgeReasoningIncoming.reason,
          rejected_at: new Date().toISOString(),
        });
        await recordLaneOutcome(params.artifactsDir, GATE_LANES.edge_reasoning, {
          kind: "rejected",
          issueCode: edgeReasoningIncoming.issueCode ?? "submission_malformed",
          message:
            edgeReasoningIncoming.reason + quarantineSurvivalNote(quarantine),
        });
        return { action: "continue", bundle };
      }
      if (edgeReasoningIncoming.status === "ok") {
        // Same hazard class as the design-review quarantine fix: a malformed
        // submission used to no-op silently inside applyEdgeReasoning (it never
        // throws), the unconditional unlink then destroyed the file, and the
        // identical edge_reasoning step re-emitted with zero signal. Tolerant-
        // unwrap first (EdgeReasoningResults is a single-array-property object,
        // so the same "exactly one array-valued top-level property" rule
        // applies, and a bare rewrites array is accepted too); anything else is
        // quarantined and named in the re-emitted step's prompt.
        const unwrapped = unwrapSubmissionArray(edgeReasoningIncoming.value);
        if (!unwrapped.ok) {
          const quarantine = await quarantineSubmissionFile(
            params.artifactsDir,
            edgeReasoningIncoming.path,
            GATE_LANES.edge_reasoning,
          );
          await recordEdgeReasoningRejection(params.artifactsDir, {
            lane: GATE_LANES.edge_reasoning,
            quarantine_path: quarantine.quarantinePath,
            reason: unwrapped.reason,
            rejected_at: new Date().toISOString(),
          });
          await recordLaneOutcome(params.artifactsDir, GATE_LANES.edge_reasoning, {
            kind: "rejected",
            issueCode: "submission_contract_invalid",
            message: unwrapped.reason + quarantineSurvivalNote(quarantine),
          });
          return { action: "continue", bundle };
        }
        // Apply BEFORE the deletion commits: if runStep throws, the staged
        // submission is RESTORED for the retry instead of being lost. The
        // executor is forced explicitly — the fold's engine selected this
        // obligation, so the selection is graph enrichment by construction,
        // and an unforced call would re-enter a drain.
        const applied = await runStep(
          {
            root: params.root,
            sourceRoot: requireSourceRoot(params),
            artifactsDir: params.artifactsDir,
            analyzers: analyzersRef.value,
            graphLlmEdgeReasoning: true,
            preferredExecutor: "graph_enrichment_executor",
            edgeReasoningResults: { rewrites: unwrapped.array as EdgeReasonRewrite[] },
            since: params.since,
          },
          bundle,
        );
        markSubmissionApplied(tx, edgeReasoningIncoming.path);
        await clearEdgeReasoningRejection(params.artifactsDir);
        return { action: "continue", bundle: applied.updated_bundle };
      }
      return { action: "return", result: { kind: "edge_reasoning", state, bundle, candidates } };
    }
  }
  // No undecided installs (and no pending edge reasoning): fall through to run
  // the executor below (it installs for ephemeral/permanent, uses repo/cache,
  // skips the rest).
  return { action: "fallthrough" };
}

type BranchActionResult =
  | {
      /** Submissions were consumed/refused; keep folding on the carried bundle. */
      action: "continue";
      bundle: ArtifactBundle;
    }
  | { action: "return"; result: { kind: "design_review_parallel"; state: AuditState; bundle: ArtifactBundle } }
  | { action: "return"; result: { kind: "design_review_contract"; state: AuditState; bundle: ArtifactBundle } }
  | { action: "return"; result: { kind: "design_review_conceptual"; state: AuditState; bundle: ArtifactBundle } };

/**
 * Handle the `design_review_contract` or `design_review_conceptual` submission
 * polling blocks. Checks the contract and conceptual lanes independently.
 *
 * Returns:
 *   - `continue`               → one or both lane submissions were consumed; keep folding.
 *   - `design_review_parallel` → both passes still needed; dispatch two lanes.
 *   - `design_review_contract` → only contract pass still needed.
 *   - `design_review_conceptual` → only conceptual pass still needed.
 *
 * Exactly these two passes exist. The pre-split combined submission
 * (`design-review-findings.json`) is retired: it is neither polled here nor
 * translated anywhere, and a pre-split directory is re-asked for both current
 * passes (see `orchestrator/state.ts`).
 */
/** Whether a completed design-review pass has gone stale vs. its snapshot. */
function passIsStale(bundle: ArtifactBundle, pass: DesignReviewPass): boolean {
  const snapshot = bundle.design_review_snapshots?.[pass];
  return !snapshot || isDesignReviewStale(snapshot, bundle);
}

// ── Submission-array quarantine (malformed-submission fix) ───────────────────
//
// `handleDesignReviewBranch` used to unconditionally `unlink` every
// design-review submission and merge ONLY when `Array.isArray(value)` — any
// other top-level shape (an object-wrapped `{findings:[...]}`, a bare string,
// two competing array properties, ...) was silently destroyed with no
// quarantine, no message, `consumed` staying false, and the identical step
// re-emitting forever. A host resubmitting the same honest mistake (most
// commonly a JSON-object-mode LLM wrapping its array in a single top-level
// key) lost its work every round with zero signal. Fixed here:
//   1. tolerant unwrap FIRST — a top-level object wrapping exactly one
//      array-valued property is unambiguous and is accepted as that array;
//   2. only a shape that survives neither the bare-array check nor the
//      unwrap is quarantined — moved to `<artifactsDir>/quarantine/`, never
//      unlinked-and-forgotten;
//   3. the quarantine is recorded on `design_assessment.rejected_submissions`
//      AND on the submission ledger so it survives the same-call `continue`
//      re-derivation, and the re-emitted design-review step names the
//      quarantined file + reason (see `renderDesignReviewRejectionNotice`,
//      threaded in nextStepCommand.ts).
//
// P25-f closes the remaining half: an ACCEPTED array is no longer deleted here.
// Deleting at unwrap time meant a submission the caller then had no target to
// merge into was gone — valid work destroyed with no quarantine and no record.
// The caller now unlinks after it has applied the value, exactly as the object
// variant has always worked, so a submission is only ever destroyed once its
// content is somewhere else.

type ConsumeArraySubmissionResult<T> =
  | { status: "absent" }
  | { status: "ok"; value: T[]; path: string }
  | {
      status: "quarantined";
      /** `null` when the copy to quarantine failed — see `QuarantineOutcome`. */
      quarantinePath: string | null;
      lane: string;
      reason: string;
    };

// `quarantineSubmissionFile` moved to `foldTransaction.ts` (the staging/commit
// module owns submission-file lifecycle mechanics); imported above.

/**
 * The ONE spelling of a refusal reason. The quarantine helper writes it to
 * stderr and to the ledger; `consumeArraySubmission` also returns it to the
 * caller, which records it on `rejected_submissions`. Two spellings would make
 * the notice the host reads disagree with the record the run keeps.
 */
function stagedDeliveryObservationId(tx: FoldTransaction | undefined, path: string): string | undefined {
  return tx?.staged.find(staged => staged.stagingPath === path)?.deliveryObservationId;
}

function describeSubmissionFailure(error: ZodError | string): string {
  return typeof error === "string" ? error : describeZodIssues(error);
}

/**
 * Quarantine a submission that failed zod validation — or failed to parse as
 * JSON at all (a plain string reason): move it off its bound path (never
 * unlink-and-discard), write a stderr diagnostic naming the quarantined file +
 * the error, and record the refusal on the submission ledger so a repaired run
 * stays distinguishable from a clean one. The single loud-quarantine path
 * shared by every schema-validated gate (`runOmittableGate` +
 * `handleIntentEquivalenceBranch` + the charter lane loop) so the "quarantine
 * loudly" property cannot drift between them. Returns the quarantine path, or
 * `null` when the copy to quarantine failed and the content is still at its
 * original path — see `QuarantineOutcome`.
 */
async function quarantineMisshapedSubmission(
  artifactsDir: string,
  filePath: string,
  lane: string,
  error: ZodError | string,
  options?: {
    includeRepairSource?: boolean;
    deliveryObservationId?: string;
    /**
     * Override the classification a bare string reason otherwise implies. A
     * string used to mean "the bytes were not JSON at all"; the item-contract
     * refusal in `consumeArraySubmission` also arrives as a string — it is
     * assembled from many items' issues — but it is a CONTRACT failure, and a
     * ledger that calls it malformed sends a repair run after the wrong defect.
     */
    issueCode?: "submission_malformed" | "submission_contract_invalid";
  },
): Promise<string | null> {
  const reason = describeSubmissionFailure(error);
  const quarantine = await quarantineSubmissionFile(artifactsDir, filePath, lane);
  process.stderr.write(
    `[audit-code] ${lane} submission ${quarantineLocationPhrase(quarantine)}` +
      `${quarantineSurvivalNote(quarantine)}: ${reason}. ` +
      `Fix the shape and resubmit.\n`,
  );
  await recordLaneOutcome(artifactsDir, lane, {
    kind: "rejected",
    issueCode:
      options?.issueCode ??
      (typeof error === "string" ? "submission_malformed" : "submission_contract_invalid"),
    deliveryObservationId: options?.deliveryObservationId,
    message: reason + quarantineSurvivalNote(quarantine) +
      (options?.includeRepairSource && quarantine.quarantinePath
        ? `\nRepair the existing findings from ${quarantine.quarantinePath}; retain their substance and correct the reported contract failures.`
        : ""),
  });
  return quarantine.quarantinePath;
}

/**
 * Read a lane submission expected to be an array (or a top-level object
 * wrapping exactly one array-valued property, the tolerant unwrap). Accepts
 * either shape; any other shape is quarantined (never unlinked-and-discarded)
 * and reported with a reason.
 *
 * `itemSchema` parses EACH element. Supply it whenever the lane has an item
 * contract; the envelope alone is not one.
 *
 * WHY THE ITEM PARSE LIVES HERE (owner decision, 2026-09-17). This is the ONE
 * site that quarantines an array submission and appends the ledger event, which
 * is the property `withRejectedDesignReviewSubmission` below depends on: a
 * second refusal site makes one rejection read as two on a record whose whole
 * value is counting them. It is also the first boundary holding both halves —
 * the bytes and the contract they must meet.
 *
 * WHAT IT FIXES. The design-review doors used to disagree about the same
 * submission. Each deep-fan-out perspective was parsed item by item
 * (`loadConceptualPerspectiveFindings`) and the judge was parsed whole
 * (`ConceptualJudgeSubmissionSchema`), while the contract and shallow-conceptual
 * doors parsed nothing. So the worked example every design-review prompt renders
 * — which puts the enum alternation in the VALUE,
 * `"severity": "one of: critical, high, medium, low, info"` — was refused on one
 * path and stamped `grounding: {status: "grounded"}` on another. That finding
 * then ranked below everything, because `SEVERITY_RANK[severity]` is `undefined`,
 * and was never picked for selective deepening: kept, unrankable, and reported
 * as grounded.
 *
 * An accepted submission is NOT deleted here (P25-f) — the caller unlinks after
 * it has applied the value, so a submission is never destroyed before its
 * content has landed somewhere else.
 */
export async function consumeArraySubmission<T>(
  artifactsDir: string,
  lane: string,
  tx?: FoldTransaction,
  itemSchema?: ZodTypeAny,
  currentInputRevision?: CurrentReviewInputRevision,
): Promise<ConsumeArraySubmissionResult<T>> {
  const incoming = await tryConsumeSubmission<unknown>(artifactsDir, lane, tx, currentInputRevision);
  if (incoming.status === "absent") return { status: "absent" };
  if (incoming.status === "malformed") {
    const quarantine = await quarantineSubmissionFile(
      artifactsDir,
      incoming.path,
      lane,
    );
    await recordLaneOutcome(artifactsDir, lane, {
      kind: "rejected",
      issueCode: incoming.issueCode ?? "submission_malformed",
      deliveryObservationId: stagedDeliveryObservationId(tx, incoming.path),
      message: incoming.reason + quarantineSurvivalNote(quarantine),
    });
    return {
      status: "quarantined",
      quarantinePath: quarantine.quarantinePath,
      lane,
      reason: incoming.reason,
    };
  }
  const { value, path } = incoming;
  const unwrapped = unwrapSubmissionArray(value);
  if (unwrapped.ok && itemSchema) {
    const parsed = parseSubmissionArrayItems(unwrapped.array, itemSchema);
    if (!parsed.ok) {
      const quarantinePath = await quarantineMisshapedSubmission(
        artifactsDir,
        path,
        lane,
        parsed.reason,
        { includeRepairSource: true, issueCode: "submission_contract_invalid", deliveryObservationId: stagedDeliveryObservationId(tx, path) },
      );
      return { status: "quarantined", quarantinePath, lane, reason: parsed.reason };
    }
    return { status: "ok", value: parsed.array as T[], path };
  }
  if (unwrapped.ok) {
    return { status: "ok", value: unwrapped.array as T[], path };
  }
  const quarantine = await quarantineSubmissionFile(artifactsDir, path, lane);
  await recordLaneOutcome(artifactsDir, lane, {
    kind: "rejected",
    issueCode: "submission_contract_invalid",
    deliveryObservationId: stagedDeliveryObservationId(tx, path),
    message: unwrapped.reason + quarantineSurvivalNote(quarantine),
  });
  return {
    status: "quarantined",
    quarantinePath: quarantine.quarantinePath,
    lane,
    reason: unwrapped.reason,
  };
}

type ConsumeObjectSubmissionResult =
  | { status: "absent" }
  | { status: "ok"; value: Record<string, unknown>; path: string }
  | {
      status: "quarantined";
      /** `null` when the copy to quarantine failed — see `QuarantineOutcome`. */
      quarantinePath: string | null;
      reason: string;
    };

/**
 * Read a lane submission expected to be a plain top-level object (a
 * key → value map, e.g. the analyzer decisions). A non-object value — null,
 * an array, a bare primitive — is quarantined with a stderr diagnostic rather
 * than left lingering at the bound path (where it used to make the emitting
 * step re-ask silently forever). An accepted file is NOT deleted here — the
 * caller unlinks after applying, so a crash mid-apply retains the submission
 * for the retry.
 */
export async function consumeObjectSubmission(
  artifactsDir: string,
  lane: string,
  tx?: FoldTransaction,
  currentInputRevision?: CurrentReviewInputRevision,
): Promise<ConsumeObjectSubmissionResult> {
  const incoming = await tryConsumeSubmission<unknown>(artifactsDir, lane, tx, currentInputRevision);
  if (incoming.status === "absent") return { status: "absent" };
  if (incoming.status === "malformed") {
    const quarantine = await quarantineSubmissionFile(
      artifactsDir,
      incoming.path,
      lane,
    );
    process.stderr.write(
      `[audit-code] ${lane} submission ${quarantineLocationPhrase(quarantine)}` +
        `${quarantineSurvivalNote(quarantine)}: ${incoming.reason}. ` +
        `Fix the JSON and resubmit.\n`,
    );
    await recordLaneOutcome(artifactsDir, lane, {
      kind: "rejected",
      issueCode: incoming.issueCode ?? "submission_malformed",
      deliveryObservationId: stagedDeliveryObservationId(tx, incoming.path),
      message: incoming.reason + quarantineSurvivalNote(quarantine),
    });
    return {
      status: "quarantined",
      quarantinePath: quarantine.quarantinePath,
      reason: incoming.reason,
    };
  }
  const { value, path } = incoming;
  if (isRecord(value)) {
    return { status: "ok", value, path };
  }
  const reason = describeSubmissionShapeMismatch(value);
  const quarantine = await quarantineSubmissionFile(artifactsDir, path, lane);
  process.stderr.write(
    `[audit-code] ${lane} submission ${quarantineLocationPhrase(quarantine)}` +
      `${quarantineSurvivalNote(quarantine)}: expected a JSON object, got ${reason}. ` +
      `Fix the shape and resubmit.\n`,
  );
  await recordLaneOutcome(artifactsDir, lane, {
    kind: "rejected",
    issueCode: "submission_contract_invalid",
    deliveryObservationId: stagedDeliveryObservationId(tx, path),
    message: reason + quarantineSurvivalNote(quarantine),
  });
  return {
    status: "quarantined",
    quarantinePath: quarantine.quarantinePath,
    reason,
  };
}

type ConsumeConceptualSubmissionResult =
  | { status: "absent" }
  | {
      status: "ok";
      findings: Finding[];
      adjudication?: ConceptualReviewAdjudication;
      path: string;
    }
  | {
      status: "quarantined";
      quarantinePath: string | null;
      lane: string;
      reason: string;
    };

/**
 * Deep conceptual judges return a richer object than the shallow single-agent
 * pass. The tool-owned current-round manifest selects the exact perspective
 * files to validate and makes stale round output fail closed. Without a
 * manifest this remains the shallow findings-array contract.
 */
async function consumeConceptualSubmission(
  artifactsDir: string,
  tx: FoldTransaction,
  currentInputRevision: string,
): Promise<ConsumeConceptualSubmissionResult> {
  const lane = GATE_LANES.design_review_conceptual;
  const manifest = await readConceptualReviewRoundManifest(artifactsDir);
  if (!manifest) {
    const result = await consumeArraySubmission<Finding>(
      artifactsDir,
      lane,
      tx,
      SubmittedDesignFindingSchema,
      currentInputRevision,
    );
    return result.status === "ok"
      ? { status: "ok", findings: result.value, path: result.path }
      : result;
  }

  // A copied or modified manifest cannot authorize moving another file into
  // quarantine. Check every path before reading or mutating any submission.
  for (const perspective of manifest.perspectives) {
    const boundPath = laneSubmissionPath(artifactsDir, perspective.lane_id);
    if (relative(boundPath, perspective.result_path) !== "") {
      throw new Error(`conceptual perspective path does not match its bound lane path: ${perspective.result_path}`);
    }
  }

  const incoming = await consumeObjectSubmission(artifactsDir, lane, tx, currentInputRevision);
  if (incoming.status === "absent") return incoming;
  if (incoming.status === "quarantined") {
    return { ...incoming, lane };
  }
  const delivery = { deliveryObservationId: stagedDeliveryObservationId(tx, incoming.path) };
  // BEFORE the schema parse, deliberately. The schema omits
  // `verification_status` from every submitted finding, so a supplied value is
  // stripped SILENTLY by the parse below — and the check that names the field
  // lived only inside `buildConceptualReviewAdjudication`, which is reached with
  // the ALREADY-PARSED submission. It therefore never fired here, and a judge
  // could supply the field this whole vocabulary derives and be told nothing.
  // Refusing it at the gate is what makes the naming reach the production path.
  const suppliedStatus = suppliedToolVerdictIssue(incoming.value);
  if (suppliedStatus !== null) {
    const quarantinePath = await quarantineMisshapedSubmission(
      artifactsDir,
      incoming.path,
      lane,
      suppliedStatus,
      delivery,
    );
    return {
      status: "quarantined",
      quarantinePath,
      lane,
      reason: suppliedStatus,
    };
  }
  const parsed = ConceptualJudgeSubmissionSchema.safeParse(incoming.value);
  if (!parsed.success) {
    const quarantinePath = await quarantineMisshapedSubmission(
      artifactsDir,
      incoming.path,
      lane,
      parsed.error,
      delivery,
    );
    return {
      status: "quarantined",
      quarantinePath,
      lane,
      reason: parsed.error.message,
    };
  }

  let perspectiveFindings: Map<string, Finding[]>;
  try {
    perspectiveFindings = await loadConceptualPerspectiveFindings(manifest, (path, lane) => readAuditReviewSubmission(path, artifactsDir, lane, currentInputRevision));
  } catch (error) {
    // Only invalid bytes are quarantinable. IO errors propagate so valid
    // submissions survive a transient filesystem failure.
    if (!(error instanceof MalformedConceptualPerspectivesError)) throw error;
    for (const failure of error.failures) {
      await quarantineMisshapedSubmission(artifactsDir, failure.path, failure.lane, failure.reason, { includeRepairSource: true });
    }
    const quarantinePath = await quarantineMisshapedSubmission(artifactsDir, incoming.path, lane, error.message, delivery);
    return { status: "quarantined", quarantinePath, lane, reason: error.message };
  }
  // sites-pinned: none - Test-suite reduction removed the bound test.
  // Copy digests from tool-issued bindings, not from judge data. An input IO or
  // authority problem is not a reason to quarantine an already decoded result.
  const promptDigests = new Map(await Promise.all([...manifest.perspectives, manifest.judge].map(async lane => {
    const binding = await readAuditReviewBinding(artifactsDir, lane.lane_id);
    if (!binding || binding.requirement !== "independent" || binding.semanticInputRevision !== currentInputRevision ||
        relative(binding.promptPath, lane.prompt_path) !== "") {
      throw new Error(`Conceptual attribution cannot bind the issued prompt for ${lane.lane_id}.`);
    }
    return [lane.lane_id, binding.promptSha256] as const;
  })));
  try {
    const adjudication = buildConceptualReviewAdjudication({
      manifest,
      perspectiveFindings,
      submission: parsed.data,
      generatedAt: new Date().toISOString(),
      promptDigests,
    });
    const refusals = await readTrailingSubmissionRefusals(
      artifactsDir,
      manifest.perspectives.map((p) => laneSubmissionId(p.lane_id)),
      { runId: AUDIT_GATE_SUBMISSION_SCOPE },
    );
    // ONE ledger read for this batch. `readTrailingSubmissionRefusals` above
    // already paid for a scan; reusing ITS map as the accepted-history view
    // would be wrong (it holds refusals, not acceptances) and re-reading per
    // perspective would scan the ledger once per lane. So the shared view is
    // taken here, and the refusal question above keeps its own reader — the two
    // ask different questions and a single scan answering both would have to
    // reimplement each.
    const perspectiveHistory = await readSubmissionIngestHistory(artifactsDir, {
      runId: AUDIT_GATE_SUBMISSION_SCOPE,
    });
    for (const perspective of manifest.perspectives) {
      if (refusals.has(laneSubmissionId(perspective.lane_id))) {
        await recordLaneOutcome(
          artifactsDir,
          perspective.lane_id,
          { kind: "accepted" },
          perspectiveHistory,
        );
      }
    }
    // THE observation boundary for this round's perspective lanes. The tool
    // never ingests a perspective, so nothing else will ever close its dispatch
    // row — and the emission cannot, because once this submission lands the
    // lanes are never re-materialized (a fully delivered pass would report 0 of
    // N). Observed here, once, against the round manifest the tool wrote.
    await closeDispatchedLaneOutcomes(artifactsDir, {
      lanes: manifest.perspectives.map((perspective) => perspective.lane_id),
      roundId: manifest.round_id,
    });
    return {
      status: "ok",
      findings: parsed.data.findings,
      adjudication,
      path: incoming.path,
    };
  } catch (error) {
    const reason = errorMessage(error);
    const quarantinePath = await quarantineMisshapedSubmission(
      artifactsDir,
      incoming.path,
      lane,
      reason,
      delivery,
    );
    return { status: "quarantined", quarantinePath, lane, reason };
  }
}

/** The two decision vocabularies the operator-facing analyzer gates accept. */
const ANALYZER_CONSENT_VALUES = AnalyzerRunConsentDecisionSchema.options;
const ANALYZER_SETTING_VALUES = ANALYZER_SETTINGS;

/** Name the keys that carried no recognized value, for the ledger event. */
function describeIgnoredKeys(
  ignored: readonly string[],
  allowed: readonly string[],
): string {
  return (
    `ignored ${ignored.length} unrecognized entr${ignored.length === 1 ? "y" : "ies"} ` +
    `(${ignored.join(", ")}); recognized values are: ${allowed.join(", ")}`
  );
}

type ConsumeEnumMapResult<T extends string> =
  | { status: "absent" }
  | { status: "quarantined" }
  | {
      status: "ok";
      values: Record<string, T>;
      /** Keys whose value was not one of the recognized ones. */
      ignored: string[];
      path: string;
    };

/**
 * Read a decisions submission — a `{ "<id>": "<one of a fixed vocabulary>" }`
 * map — for the two operator-facing analyzer gates.
 *
 * The value-enum filter used to be per-gate, and both copies treated a
 * submission with ZERO recognized values as a SUCCESS: nothing was applied, the
 * file was deleted, and an `accepted` event went on the ledger, so a host that
 * answered in the wrong vocabulary had its answer destroyed, the run recorded
 * as clean, and the identical step re-emitted. A submission that says nothing
 * the gate understands is a refusal: it is quarantined (bytes kept), recorded
 * `rejected`, and re-asked. PARTIAL recognition still applies — the operator's
 * real decisions are not held hostage to one typo — with the ignored keys named
 * on the accepting event so the omission is on the record rather than in a
 * stderr line nobody kept.
 */
async function consumeEnumMapSubmission<T extends string>(
  artifactsDir: string,
  lane: string,
  allowed: readonly T[],
  tx?: FoldTransaction,
): Promise<ConsumeEnumMapResult<T>> {
  const incoming = await consumeObjectSubmission(artifactsDir, lane, tx);
  if (incoming.status === "absent") return { status: "absent" };
  if (incoming.status === "quarantined") return { status: "quarantined" };
  const values: Record<string, T> = {};
  const ignored: string[] = [];
  for (const [id, value] of Object.entries(incoming.value)) {
    if (allowed.includes(value as T)) {
      values[id] = value as T;
    } else {
      ignored.push(id);
    }
  }
  if (Object.keys(values).length > 0) {
    return { status: "ok", values, ignored, path: incoming.path };
  }
  const reason =
    `no recognized values (got: ${Object.keys(incoming.value).join(", ") || "(none)"}). ` +
    `Valid values are: ${allowed.join(", ")}.`;
  const quarantine = await quarantineSubmissionFile(
    artifactsDir,
    incoming.path,
    lane,
  );
  process.stderr.write(
    `[audit-code] ${lane} submission ${quarantineLocationPhrase(quarantine)}` +
      `${quarantineSurvivalNote(quarantine)}: ${reason} ` +
      `Fix the values and resubmit.\n`,
  );
  await recordLaneOutcome(artifactsDir, lane, {
    kind: "rejected",
    issueCode: "submission_contract_invalid",
    message: reason + quarantineSurvivalNote(quarantine),
  });
  return { status: "quarantined" };
}

// ── Edge-reasoning rejection marker ──────────────────────────────────────────
//
// graph_enrichment has no design_assessment-shaped bundle field to persist a
// rejection note on, so a quarantined edge-reasoning submission is recorded in
// a lightweight sibling marker file the re-emitted edge_reasoning step's
// prompt reads (the graph artifacts themselves are content-hashed — writing a
// note into them would churn the staleness DAG).

interface EdgeReasoningRejection {
  lane: string;
  /**
   * Where the refused submission was moved, and `null` when the copy to
   * quarantine failed so nothing was written there. Nullable in the PERSISTED
   * record too: a durable rejection that names a path holding no file is worse
   * than one that states plainly that the content was never moved.
   */
  quarantine_path: string | null;
  reason: string;
  rejected_at: string;
}

function edgeReasoningRejectionPath(artifactsDir: string): string {
  return join(artifactsDir, "quarantine", "edge-reasoning.rejection.json");
}

async function recordEdgeReasoningRejection(
  artifactsDir: string,
  rejection: EdgeReasoningRejection,
): Promise<void> {
  await mkdir(join(artifactsDir, "quarantine"), { recursive: true });
  await writeJsonFile(edgeReasoningRejectionPath(artifactsDir), rejection);
}

async function clearEdgeReasoningRejection(artifactsDir: string): Promise<void> {
  await unlink(edgeReasoningRejectionPath(artifactsDir)).catch(() => {});
}

/**
 * Render the host-facing notice for a pending quarantined edge-reasoning
 * submission, naming the quarantined file and the shape error — so the
 * re-emitted edge_reasoning step tells the host its prior submission was
 * rejected and why, rather than silently asking again. Returns `undefined`
 * when there is nothing to report.
 */
export async function renderEdgeReasoningRejectionNotice(
  artifactsDir: string,
): Promise<string | undefined> {
  let rejection: EdgeReasoningRejection;
  try {
    rejection = await readJsonFile<EdgeReasoningRejection>(
      edgeReasoningRejectionPath(artifactsDir),
    );
  } catch (error) {
    if (isFileMissingError(error)) return undefined;
    throw error;
  }
  return [
    "## Prior submission rejected",
    "",
    "Your last edge-reasoning submission did not match the expected shape and was " +
      "quarantined (not applied, not silently discarded). Fix the shape and resubmit:",
    "",
    `- lane \`${rejection.lane}\` ${describeQuarantineLocation(rejection.quarantine_path)} (${rejection.rejected_at}): ${rejection.reason}`,
    "",
    'Expected shape: {"rewrites":[{"from":"...","to":"...","kind":"...","reason":"..."}]} — ' +
      "a bare JSON array of rewrites is also accepted.",
  ].join("\n");
}

/**
 * Record a quarantined design-review submission.
 *
 * TWO homes, because they answer different questions and one of them can be
 * absent. `design_assessment.rejected_submissions` is what the re-emitted step
 * reads back to tell the host WHY its last submission was refused — so it is
 * written whenever there is an assessment to write it on. The submission ledger
 * is the durable record that a refusal happened at all, and it is written
 * unconditionally.
 *
 * This function used to open `if (!existing) return;`, which meant the one case
 * where a submission had no merge target — exactly the case where the host most
 * needs to be told something went wrong — recorded nothing anywhere. The
 * ledger closes that hole without inventing a partial `design_assessment.json`
 * for an assessment that does not exist yet: every quarantine reaches it, but
 * through the ONE site that performs the quarantine (`consumeArraySubmission`,
 * or `holdWithoutTarget` for the no-merge-target case), never a second append
 * here. Two appends per refusal made a single rejection read as two on a record
 * whose whole value is counting them.
 */
function withRejectedDesignReviewSubmission(
  existing: DesignAssessment | undefined,
  pass: RejectedDesignReviewSubmission["pass"],
  quarantined: Extract<
    ConsumeArraySubmissionResult<unknown>,
    { status: "quarantined" }
  >,
): DesignAssessment | undefined {
  if (!existing) return undefined;
  const entry: RejectedDesignReviewSubmission = {
    pass,
    lane: quarantined.lane,
    quarantine_path: quarantined.quarantinePath,
    reason: quarantined.reason,
    rejected_at: new Date().toISOString(),
  };
  // PURE rebuild — never a mutation of the carried assessment. Both derive
  // memos key on bundle identity, so an in-place edit would let an earlier
  // carry observe a later change (the aliasing hazard CX-02's record pins);
  // the persisted write is the fold's single core commit, not this site.
  return {
    ...existing,
    rejected_submissions: [
      ...(existing.rejected_submissions ?? []).filter((r) => r.pass !== pass),
      entry,
    ],
  };
}

/**
 * Render a host-facing notice for any pending quarantined design-review
 * submissions matching the given passes, naming the quarantined file and the
 * shape error — so a re-emitted design-review step tells the host its prior
 * submission was rejected and why, rather than silently asking again.
 * Returns `undefined` when there is nothing to report.
 */
export function renderDesignReviewRejectionNotice(
  bundle: ArtifactBundle,
  passes: readonly RejectedDesignReviewSubmission["pass"][],
): string | undefined {
  const rejected = (bundle.design_assessment?.rejected_submissions ?? []).filter((r) =>
    passes.includes(r.pass),
  );
  if (rejected.length === 0) return undefined;
  const lines = [
    "## Prior submission rejected",
    "",
    "Your last submission for this pass did not match the expected shape and was " +
      "quarantined (not merged, not silently discarded). Fix the shape and resubmit:",
    "",
  ];
  for (const r of rejected) {
    lines.push(
      `- **${r.pass}** — lane \`${r.lane}\` ${describeQuarantineLocation(r.quarantine_path)} (${r.rejected_at}): ${r.reason}`,
    );
  }
  lines.push(
    "",
    "Expected shape: a JSON array of findings, or a top-level object wrapping exactly " +
      'one array-valued property (e.g. `{"findings": [...]}`).',
    "",
    "EVERY finding in that array is parsed against the finding contract, so an " +
      "envelope alone is not enough. `severity` must be one of critical, high, " +
      "medium, low, info and `confidence` one of high, medium, low — the literal " +
      "words, never the alternation that lists them. `verification_status`, " +
      "`evidence_lane` and `lead_lineage` are derived at ingest and are refused " +
      "if you supply them.",
  );
  return lines.join("\n");
}

export async function handleDesignReviewBranch(
  params: Pick<NextStepParams, "artifactsDir">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<BranchActionResult> {
  // Working copies, replaced IMMUTABLY on every change — never a mutation of
  // the carried bundle's nested objects (the aliasing hazard the CX-02 record
  // pins: both derive memos key on bundle identity, and an in-place edit lets
  // an earlier carry observe a later change). `carried()` assembles the fresh
  // bundle every path hands back.
  let assessment = bundle.design_assessment;
  let snapshots = bundle.design_review_snapshots;
  let conceptualAdjudication = bundle.conceptual_review_adjudication;
  let consumed = false;
  const carried = (): ArtifactBundle => {
    const next: ArtifactBundle = { ...bundle };
    if (assessment !== undefined) next.design_assessment = assessment;
    if (snapshots !== undefined) next.design_review_snapshots = snapshots;
    if (conceptualAdjudication !== undefined) {
      next.conceptual_review_adjudication = conceptualAdjudication;
    } else {
      delete next.conceptual_review_adjudication;
    }
    if (consumed) {
      // A review changes the assessment's content, not its structural baseline.
      // Only a newly produced adjudication may bind the new assessment revision;
      // a contract-only update must leave an older adjudication stale.
      next.artifact_metadata = computeArtifactMetadata(
        next,
        bundle.artifact_metadata,
        conceptualAdjudication !== undefined && conceptualAdjudication !== bundle.conceptual_review_adjudication
          ? ["conceptual_review_adjudication.json"]
          : [],
      );
    }
    return next;
  };

  /**
   * P25-f: a valid submission with nowhere to merge it is HELD and RECORDED,
   * never consumed-and-dropped. `design_assessment` is normally present by the
   * time this branch runs (`design_assessment_current` outranks both review
   * passes in PRIORITY) — but that is a reasoning argument, and the old code
   * relied on it: it deleted the file at unwrap time and then skipped the merge
   * on `&& existing`, destroying valid work and re-emitting the identical step
   * with zero signal to the host. Quarantining keeps the bytes and puts the
   * refusal on the record, so the next pass can still use them.
   */
  const holdWithoutTarget = async (
    pass: RejectedDesignReviewSubmission["pass"],
    lane: string,
    path: string,
  ): Promise<void> => {
    const reason = "no design assessment exists yet to merge this submission into";
    const quarantine = await quarantineSubmissionFile(
      params.artifactsDir,
      path,
      lane,
    );
    process.stderr.write(
      `[audit-code] ${lane} submission ${quarantineLocationPhrase(quarantine)}` +
        `${quarantineSurvivalNote(quarantine)}: no design ` +
        `assessment exists yet to merge it into. Re-run next-step; the assessment is ` +
        `built by a higher-priority obligation.\n`,
    );
    // The ledger append belongs to the site that performs the quarantine — this
    // is the one quarantine `consumeArraySubmission` does not do — so a refusal
    // is recorded exactly once no matter which path refused it. With no
    // assessment on disk there is no `rejected_submissions` note to write, and
    // this event is the only durable record that the submission was received.
    await recordLaneOutcome(params.artifactsDir, lane, {
      kind: "rejected",
      issueCode: "submission_rejected",
      deliveryObservationId: stagedDeliveryObservationId(tx, path),
      message: `${pass} pass: ${reason}` + quarantineSurvivalNote(quarantine),
    });
  };

  // Only the two CURRENT passes are polled. The pre-split combined-findings lane
  // (`design_review_legacy`) was retired: it was a third judgment type that no
  // longer corresponds to anything the tool emits, and leaving it polled meant a
  // directory written by the pre-split release kept satisfying a pass the modern
  // tool never asked for. A resumed pre-split run now leaves BOTH modern
  // obligations unmet and is re-asked for each pass in its current shape — never
  // translated from the old lane. See the invalidation at load —
  // `designReviewPassState` in `orchestrator/state.ts`, which reads only the two
  // modern per-pass flags and never the retired combined one.
  const currentReviewInputRevision = designReviewInputRevision(bundle);
  const contractResult = await consumeArraySubmission<Finding>(
    params.artifactsDir,
    GATE_LANES.design_review_contract,
    tx,
    SubmittedDesignFindingSchema,
    currentReviewInputRevision,
  );
  const conceptualResult = await consumeConceptualSubmission(
    params.artifactsDir,
    tx,
    designReviewInputRevision(bundle, "conceptual"),
  );

  if (contractResult.status === "quarantined") {
    assessment = withRejectedDesignReviewSubmission(assessment, "contract", contractResult);
  } else if (contractResult.status === "ok" && assessment) {
    assessment = {
      ...assessment,
      contract_findings: groundDesignFindings(contractResult.value, bundle.repo_manifest),
      contract_reviewed: true,
      rejected_submissions: (assessment.rejected_submissions ?? []).filter(
        (r) => r.pass !== "contract",
      ),
    };
    consumed = true;
  } else if (contractResult.status === "ok") {
    await holdWithoutTarget(
      "contract",
      GATE_LANES.design_review_contract,
      contractResult.path,
    );
  }

  if (conceptualResult.status === "quarantined") {
    assessment = withRejectedDesignReviewSubmission(assessment, "conceptual", conceptualResult);
  } else if (conceptualResult.status === "ok" && assessment) {
    assessment = {
      ...assessment,
      // Two TOOL-computed verdicts, stamped side by side at the one ingest
      // boundary, on the two different questions a reader conflates otherwise:
      // grounding asks whether the finding CITES something real (and on this
      // path certifies only that a component path exists), verification asks
      // whether the DEFECT is present at HEAD. The verification fold reads the
      // judge's per-candidate claims, so it must run against the adjudication
      // this same submission produced — never a host-supplied value.
      conceptual_findings: deriveConceptualVerificationStatus(
        groundDesignFindings(conceptualResult.findings, bundle.repo_manifest),
        conceptualResult.adjudication,
      ),
      conceptual_reviewed: true,
      rejected_submissions: (assessment.rejected_submissions ?? []).filter(
        (r) => r.pass !== "conceptual",
      ),
    };
    conceptualAdjudication = conceptualResult.adjudication;
    consumed = true;
  } else if (conceptualResult.status === "ok") {
    await holdWithoutTarget(
      "conceptual",
      GATE_LANES.design_review_conceptual,
      conceptualResult.path,
    );
  }

  if (consumed && assessment) {
    // Snapshot each just-completed pass (B2 parity port): record the verdict +
    // the semantic projection of the structural inputs it reviewed, so a later
    // upstream change re-stales the pass and the re-emit can be diff-scoped
    // rather than a blind full re-run. The snapshot VALUE rides the carried
    // bundle (so this fold's own staleness derivation sees the pass fresh) and
    // its WRITE is staged on the transaction, committing WITH the core — a
    // snapshot lost between fold and commit would silently mark a completed
    // pass satisfied (CX-02 landing 2).
    const reviewedAt = new Date().toISOString();
    // The snapshot projects only the structural inputs and the assessment, so
    // the reviewed bundle needs no metadata recompute.
    const reviewed: ArtifactBundle = { ...bundle, design_assessment: assessment };
    if (contractResult.status === "ok") {
      const snapshot = buildDesignReviewSnapshot(
        "contract",
        assessment.contract_findings ?? [],
        reviewed,
        reviewedAt,
      );
      tx.pendingSnapshots.push(snapshot);
      snapshots = { ...(snapshots ?? {}), contract: snapshot };
      markSubmissionApplied(tx, contractResult.path);
    }
    if (conceptualResult.status === "ok") {
      const snapshot = buildDesignReviewSnapshot(
        "conceptual",
        assessment.conceptual_findings ?? [],
        reviewed,
        reviewedAt,
      );
      tx.pendingSnapshots.push(snapshot);
      snapshots = { ...(snapshots ?? {}), conceptual: snapshot };
      markSubmissionApplied(tx, conceptualResult.path);
    }
    return { action: "continue", bundle: carried() };
  }

  // Determine which passes still need to run. A completed pass whose snapshot has
  // gone stale (a structural input changed in projection) is NOT done — it must
  // re-run as a diff-based re-review. This mirrors the obligation staleness in
  // `designReviewPassState`. Checked against the CARRIED bundle so a rejection
  // note recorded above reaches the re-emitted step's renderer.
  const current = carried();
  const contractDone =
    current.design_assessment?.contract_reviewed === true &&
    !passIsStale(current, "contract");
  const conceptualDone =
    current.design_assessment?.conceptual_reviewed === true &&
    !passIsStale(current, "conceptual");

  if (!contractDone && !conceptualDone) {
    return { action: "return", result: { kind: "design_review_parallel", state, bundle: current } };
  }
  if (!contractDone) {
    return { action: "return", result: { kind: "design_review_contract", state, bundle: current } };
  }
  if (!conceptualDone) {
    return { action: "return", result: { kind: "design_review_conceptual", state, bundle: current } };
  }

  // Both done — should not normally reach here (obligations would be satisfied).
  return { action: "continue", bundle: current };
}

// ── Tier C2: consolidated "omittable host gate" engine ─────────────────────────
//
// Single-lane host gates poll and validate a bound submission before deciding
// whether to apply it, omit deterministically, or emit a host step. The driver
// owns that lifecycle; each descriptor supplies only the lane, schema, apply
// operation, and omission policy. Charter extraction shares the OUTER outcome
// adapter only: its custom inner lifecycle checks omission before materializing
// packets and consuming its per-kind lanes.
//
// graph_enrichment and design_review do NOT fit this shape and are
// intentionally NOT routed through `runOmittableGate` — forcing them in would
// paper over real differences rather than carry them:
//   - graph_enrichment polls TWO independent lane submissions in sequence, each
//     gated by its own "is a decision still owed" predicate CHECKED BEFORE
//     attempting to consume (the opposite order from the shape above, which
//     always tries to consume first, ceiling-check second). Its stage-1 apply
//     is `persistAnalyzerSettings` + a value-validation stderr diagnostic, not
//     a `runAuditStep` dispatch; its "nothing to do" terminal state is named
//     `fallthrough`, not `run_omit` (same caller-side effect, kept as its own
//     literal so `handleGraphEnrichmentBranch`'s existing action union — and
//     the tests asserting `"fallthrough"` — stay untouched).
//   - design_review polls TWO lane submissions (contract and conceptual),
//     INDEPENDENTLY of each other (both are checked and, if valid, applied —
//     not first-match-wins) and merged into a single write plus a
//     per-just-applied-pass snapshot capture; its final decision picks one of
//     THREE step kinds off TWO independent booleans, not one ceiling check
//     against one step kind. There is no `run_omit` branch at all — an
//     unsatisfied pass always returns a host step, never an autonomous omit.

/** The common action shape of omittable host-gate branches. */
type OmittableGateAction<TStepKind extends string> =
  | {
      /** A submission was consumed + applied; keep folding on the carried bundle. */
      action: "continue";
      bundle: ArtifactBundle;
    }
  | { action: "run_omit" }
  | { action: "return"; result: { kind: TStepKind; state: AuditState; bundle: ArtifactBundle } };

/** The path option each path-applied gate hands its forced executor. */
type GateSubmissionPathKey =
  | "narrativeResultsPath"
  | "intentEquivalenceVerdictPath"
  | "criticalFlowFallbackResultsPath"
  | "charterComparisonSubmissionPath"
  | "charterFidelitySubmissionPath"
  | "clarificationAnswersPath";

/**
 * The `apply` most omittable gates share: the forced single-step dispatch of
 * `executor` on the carried bundle, handed the consumed submission's path under
 * `pathKey`. The systemic challenge also passes a content hash, so it keeps its own.
 */
function applyByPath(
  executor: string,
  pathKey: GateSubmissionPathKey,
): OmittableGateDescriptor<unknown, string>["apply"] {
  return (_value, path, p, foldBundle) =>
    runAuditStepUnlocked(
      {
        root: p.root,
        sourceRoot: requireSourceRoot(p),
        artifactsDir: p.artifactsDir,
        preferredExecutor: executor,
        [pathKey]: path,
        scopeIndexMemo: p.scopeIndexMemo,
      },
      foldBundle,
    );
}

type CriticalFlowFallbackBranchResult = OmittableGateAction<"critical_flow_fallback">;
type IntentEquivalenceBranchResult = OmittableGateAction<"intent_equivalence">;
type SynthesisNarrativeBranchResult = OmittableGateAction<"synthesis_narrative">;
type CharterExtractionBranchResult = OmittableGateAction<"charter_extraction">;
type CharterComparisonBranchResult = OmittableGateAction<"charter_comparison">;
type CharterFidelityBranchResult = OmittableGateAction<"charter_fidelity">;
type CharterClarificationBranchResult = OmittableGateAction<"charter_clarification">;
type SystemicChallengeBranchResult = OmittableGateAction<"systemic_challenge">;

interface OmittableGateDescriptor<TIncoming, TStepKind extends string> {
  /** The step kind this gate returns when a host turn is owed. */
  kind: TStepKind;
  /** The lane whose bound submission path this gate polls. */
  lane: string;
  /**
   * Schema the consumed submission MUST satisfy before it is applied. REQUIRED —
   * the compiler enumerates every gate so a new one cannot forget it. A mis-shaped
   * submission is quarantined loudly (moved to `quarantine/`, stderr diagnostic
   * naming the lane + shape error) and the gate falls through to shouldOmit/return;
   * it is NEVER handed to the executor to crash on (raw `.parse()`) or silently
   * degrade (bare cast). Single-sources the quarantine-loudly property for every
   * gate this engine drives.
   */
  schema: ZodTypeAny;
  /**
   * Apply the consumed value: the LOCK-FREE forced single-step dispatch this
   * gate's host turn feeds, run against the fold's carried bundle. Returns the
   * advance result so the fold transitions on `updated_bundle` — a disk reload
   * here would read the fold's own unwritten state and roll it back.
   */
  apply: (
    value: TIncoming,
    path: string,
    params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
    bundle: ArtifactBundle,
    staged: { contentHash?: string },
  ) => Promise<AdvanceAuditResult>;
  /**
   * True when no host turn is owed this pass — the caller should run the
   * deterministic omit executor instead of surfacing the step. Evaluated only
   * when nothing was consumed; may itself encode several sequential checks
   * (charter_clarification and systemic_challenge each fold 2-3 short-circuit
   * checks into this one predicate — behavior-identical to evaluating them in
   * sequence, since none of them has a side effect).
   */
  shouldOmit: (bundle: ArtifactBundle) => boolean;
  admissionIssue?: (value: TIncoming, bundle: ArtifactBundle) => string | undefined;
}

/**
 * Drive one "poll the lane → apply+continue, else omit-or-return" gate — the
 * single-lane lifecycle. Charter extraction, graph enrichment, and design
 * review retain their custom inner ordering and consumption policies.
 */
async function runOmittableGate<TIncoming, TStepKind extends string>(
  descriptor: OmittableGateDescriptor<TIncoming, TStepKind>,
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<OmittableGateAction<TStepKind>> {
  const incoming = await tryConsumeSubmission<unknown>(
    params.artifactsDir,
    descriptor.lane,
    tx,
    auditLaneReviewRequirement(descriptor.lane) === "ordinary" ? undefined : () => currentAuditReviewInputRevision(requireSourceRoot(params), bundle, descriptor.lane),
  );
  if (incoming.status === "malformed") {
    // Not-JSON submission: same quarantine-loudly lifecycle as a mis-shaped one.
    await quarantineMisshapedSubmission(
      params.artifactsDir,
      incoming.path,
      descriptor.lane,
      incoming.reason,
    );
  } else if (incoming.status === "ok") {
    const parsed = descriptor.schema.safeParse(incoming.value);
    const issue = parsed.success && descriptor.admissionIssue?.(parsed.data as TIncoming, bundle);
    if (parsed.success && !issue) {
      const applied = await descriptor.apply(
        parsed.data as TIncoming,
        incoming.path,
        params,
        bundle,
        { contentHash: incoming.contentHash },
      );
      // Deletion + the accepted event commit WITH the core write; a throw
      // between here and the commit restores the staged submission instead.
      markSubmissionApplied(tx, incoming.path);
      return { action: "continue", bundle: applied.updated_bundle };
    }
    // Mis-shaped submission: quarantine loudly and fall through to
    // shouldOmit/return — never hand it to the executor to crash on or silently
    // treat as an empty "reviewed, found nothing" result.
    await quarantineMisshapedSubmission(
      params.artifactsDir,
      incoming.path,
      descriptor.lane,
      parsed.success ? issue || "Gate submission does not match the live obligation." : parsed.error,
      { issueCode: "submission_contract_invalid" },
    );
  }
  if (descriptor.shouldOmit(bundle)) {
    return { action: "run_omit" };
  }
  return { action: "return", result: { kind: descriptor.kind, state, bundle } };
}

/**
 * Handle the `synthesis_narrative_executor` submission-polling block.
 * Returns:
 *   - `continue`  → a narrative submission was consumed + applied (progress
 *     made); re-scan on the reloaded bundle.
 *   - `return`    → a host turn is still needed (narrative enabled, none supplied
 *     yet); emit the synthesis_narrative step.
 *   - `run_omit`  → narrative disabled; run the deterministic omit executor (it
 *     writes the `status:omitted` marker, satisfying synthesis_narrative_current).
 *     This MUST make progress, never a no-op reload — otherwise the obligation
 *     stays actionable and the fold spins (the guards do not cover this branch).
 */
export async function handleSynthesisNarrativeBranch(
  params: Pick<
    NextStepParams,
    "root" | "artifactsDir" | "narrativeEnabled" | "scopeIndexMemo"
  >,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<SynthesisNarrativeBranchResult> {
  return runOmittableGate<SynthesisNarrative, "synthesis_narrative">(
    {
      kind: "synthesis_narrative",
      lane: GATE_LANES.synthesis_narrative,
      schema: LANE_SUBMISSION_SCHEMAS[GATE_LANES.synthesis_narrative]!,
      apply: applyByPath("synthesis_narrative_executor", "narrativeResultsPath"),
      // Narrative disabled: omit (run the deterministic omit executor below).
      // Single-sourced with the plan draw's classifier (obligationPolicy.ts).
      shouldOmit: () =>
        synthesisNarrativeOmits({ narrativeEnabled: params.narrativeEnabled }),
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Handle the `intent_equivalence_executor` polling block (DD-9), using the
 * common consume-before-omit lifecycle and schema quarantine. Returns:
 *   - `continue`  → a valid verdict was consumed + committed; re-scan.
 *   - `run_omit`  → a deterministic arm owns the resolution (baseline stamp /
 *     gate-version-stale / structured delta) — run the executor, stay drainable.
 *   - `return`    → a prose-only delta awaits the host judge; emit the step.
 */
export async function handleIntentEquivalenceBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<IntentEquivalenceBranchResult> {
  const lane = GATE_LANES.intent_equivalence;
  return runOmittableGate<IntentEquivalenceVerdictSubmission, "intent_equivalence">(
    {
      kind: "intent_equivalence",
      lane,
      schema: LANE_SUBMISSION_SCHEMAS[lane]!,
      admissionIssue: (value, live) => validateIntentVerdictBinding(deriveIntentEquivalenceStatus(live), value)?.message,
      apply: applyByPath("intent_equivalence_executor", "intentEquivalenceVerdictPath"),
      shouldOmit: intentEquivalenceOmits,
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Handle the `critical_flow_fallback_executor` submission-polling block.
 * The obligation is only ever selected when the deterministic flow inference
 * marked itself below the confidence bar (`critical_flows.fallback_required`),
 * so — unlike the synthesis-narrative / charter gates — there is NO autonomous
 * omit: the host (always the LLM, conversation-first) is expected to author the
 * enrichment. Returns:
 *   - `continue`  → a submission file was consumed + persisted; re-scan (structure
 *     then re-stales + rebuilds critical_flows off the merged flows).
 *   - `return`    → no submission yet; emit the critical_flow_fallback host step.
 * `run_omit` is never returned (shouldOmit is constant-false).
 */
export async function handleCriticalFlowFallbackBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<CriticalFlowFallbackBranchResult> {
  return runOmittableGate<CriticalFlowFallbackResult, "critical_flow_fallback">(
    {
      kind: "critical_flow_fallback",
      lane: GATE_LANES.critical_flow_fallback,
      schema: LANE_SUBMISSION_SCHEMAS[GATE_LANES.critical_flow_fallback]!,
      apply: applyByPath("critical_flow_fallback_executor", "criticalFlowFallbackResultsPath"),
      // Never omit: the obligation is only reached when the deterministic bar
      // failed, and the host is always available to author the enrichment.
      shouldOmit: () => false,
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Handle the `charter_extraction_executor` submission-polling block
 * (Phase C). Mirrors the synthesis-narrative branch:
 *   - every per-kind lane present and valid → assemble+gate the merge via the
 *     preferred executor (ingest), then `continue`;
 *   - otherwise a `shallow` ceiling → `run_omit` (the deterministic executor
 *     writes an empty `status:omitted` register — the conversation-first default,
 *     no host turn);
 *   - a `deep`/`deepest` ceiling with no submission yet → `return` the host step
 *     that renders the charter-extraction prompt.
 */
/**
 * Materialize one charter kind's evidence packet and its coverage manifest into
 * the lane assets and return the packet's digest. The emitter calls it for every
 * kind (each lane reads its packet), and so does the merge (the executor checks
 * every lane's citations against its kind's manifest — a CARRIED lane's
 * included — and folds every kind's coverage into the register). Idempotent:
 * the packet derives from the bundle and the frozen snapshot.
 */
export async function writeCharterLaneAssets(params: {
  sourceRoot: string;
  artifactsDir: string;
  bundle: ArtifactBundle;
  kind: CharterKind;
}): Promise<{ packetPath: string; packet: MaterializedCharterPacket; digest: string }> {
  const packetPath = join(laneAssetsDir(params.artifactsDir), charterExtractionPacketFilename(params.kind));
  const packet = await materializeCharterPacket({ root: params.sourceRoot, bundle: params.bundle, kind: params.kind });
  await writeTextFile(packetPath, packet.markdown);
  await writeJsonFile(
    join(laneAssetsDir(params.artifactsDir), charterExtractionCoverageFilename(params.kind)),
    buildCharterPacketManifest(params.kind, packet.excerpts, packet.coverage),
  );
  return { packetPath, packet, digest: hashContent(packet.markdown) };
}

export async function handleCharterExtractionBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<CharterExtractionBranchResult> {
  if (usePurposeHandoff(bundle)) {
    return { action: "return", result: { kind: "charter_extraction", state, bundle } };
  }
  // Shallow ceiling (default): omit deterministically, no host turn, no lanes.
  // Single-sourced with the plan draw's classifier (obligationPolicy.ts).
  if (charterExtractionOmits(bundle)) {
    return { action: "run_omit" };
  }
  const ceiling = resolveCharterCeiling(bundle.intent_checkpoint);
  // Per-kind blind lanes (design resolution 2): one goal-DAG submission file per
  // kind, each validated at THIS chokepoint — schema shape + kind purity (a lane
  // may only carry its own kind; anything else is a mis-routed submission). An
  // invalid lane is quarantined loudly and the step re-emits naming it; valid
  // lanes stay on disk untouched (K-of-N resume), and only when EVERY lane is
  // present and valid does the tool merge them into the single submission the
  // executor ingests (`assembleLaneGraph` per lane: cycles refused, levels
  // derived, scopes grounded against the repo universe with every unknown file
  // named — never silently narrowed).
  const kinds = charterExtractionKindsForCeiling(ceiling);
  const universe = new Set(
    (bundle.repo_manifest?.files ?? []).map((file) => file.path),
  );
  const laneValues = new Map<CharterKind, { value: CharterLaneSubmission; path: string }>();
  // A kind whose packet did not change since the previous register's lane was
  // written is CARRIED (the emitter asked no lane for it); every other kind is
  // authored from a lane submission. The digest is the one each authored lane
  // records.
  const carried = new Map<CharterKind, NonNullable<ReturnType<typeof carriedCharterLane>>>();
  const digests = new Map<CharterKind, string>();
  for (const kind of kinds) {
    const { digest } = await writeCharterLaneAssets({
      sourceRoot: requireSourceRoot(params),
      artifactsDir: params.artifactsDir,
      bundle,
      kind,
    });
    digests.set(kind, digest);
    const reused = carriedCharterLane(bundle, kind, digest);
    if (reused !== undefined) carried.set(kind, reused);  }
  let quarantinedAny = false;
  for (const kind of kinds) {
    if (carried.has(kind)) continue;
    const lane = charterExtractionLane(kind);
    // Staged per lane; an INCOMPLETE set is restored to its bound paths at
    // commit (un-applied), which is exactly the K-of-N resume the design
    // wants — pending lanes survive on disk until every lane is present.
    const incoming = await tryConsumeSubmission<unknown>(params.artifactsDir, lane, tx, () => currentAuditReviewInputRevision(requireSourceRoot(params), bundle, lane));
    if (incoming.status === "absent") continue;
    if (incoming.status === "malformed") {
      quarantinedAny = true;
      await quarantineMisshapedSubmission(
        params.artifactsDir,
        incoming.path,
        lane,
        incoming.reason,
      );
      continue;
    }
    const parsed = charterLaneSchema(universe, kind).safeParse(incoming.value);
    if (parsed.success) {
      laneValues.set(kind, { value: parsed.data as CharterLaneSubmission, path: incoming.path });
    } else {
      quarantinedAny = true;
      await quarantineMisshapedSubmission(
        params.artifactsDir,
        incoming.path,
        lane,
        parsed.error,
      );
    }
  }
  if (!quarantinedAny && laneValues.size + carried.size === kinds.length) {
    // Complete + valid: tool-side merge (stable by lane order = canonical kind
    // order), then one executor ingest; unlink lane files only after apply.
    // The post-apply unlink is the standard consumed-submission lifecycle
    // (every gate unlinks after a successful apply) — K-of-N persistence
    // applies only WHILE lanes are pending. Leaving consumed lane files behind
    // would make a later staleness-triggered re-extraction read them as fresh
    // results and silently skip re-authoring.
    // The TOOL stamps each lane's kind here. The lane no longer states it: the
    // submission arrived on a lane-bound path, so the path IS the answer to
    // "which lane is this", and asking the lane to restate it only ever let the
    // lane check itself (owner review of prompt 8, 2026-09-17).
    const merged: CharterExtractionMerged = {
      // `inputs` was checked at the gate; the merged lane carries the DAG only.
      lanes: kinds.filter((kind) => !carried.has(kind)).map((kind) => {
        const { inputs: _declared, ...dag } = laneValues.get(kind)!.value;
        return { kind, packet_sha256: digests.get(kind)!, ...dag };
      }),
      carried: [...carried.values()],
    };
    // The merged submission is TOOL-written, so it lives with the other lane
    // assets rather than under `submissions/` (which holds only what a host
    // wrote). It is handed to the executor by path and deleted after ingest.
    const mergedPath = join(
      laneAssetsDir(params.artifactsDir),
      CHARTER_EXTRACTION_MERGED_FILENAME,
    );
    await writeJsonFile(mergedPath, merged);
    const applied = await runAuditStepUnlocked(
      {
        root: params.root,
        sourceRoot: requireSourceRoot(params),
        artifactsDir: params.artifactsDir,
        preferredExecutor: "charter_extraction_executor",
        charterSubmissionPath: mergedPath,
        scopeIndexMemo: params.scopeIndexMemo,
      },
      bundle,
    );
    await unlink(mergedPath).catch(() => {});
    for (const lane of laneValues.values()) {
      // Deletion + accepted events commit WITH the core write (lane.path is
      // the STAGED file — a throw before the commit restores every lane).
      markSubmissionApplied(tx, lane.path);
    }
    // Evidence packets are consumed inputs like the lane submissions — a stale
    // packet left behind would feed a later re-extraction yesterday's evidence.
    // That property is preserved verbatim (the emitter's read path is empty
    // afterwards); what changed is that the bytes are ARCHIVED by content hash
    // first, so "what exactly did this lane read" stays answerable instead of
    // resting on the lane's own testimony. Never throws — the submission is
    // already applied here, so a retention failure is RECORDED (an
    // `archived: false` index row that keeps the source), never a fold abort.
    await archiveCharterPackets({
      artifactsDir: params.artifactsDir,
      kinds,
    });
    // The coverage manifests are consumed inputs too, and their content is now in
    // two other places: folded into the register's `evidence_coverage`, and
    // inside the archived packet's own machine header. P25-f satisfied.
    for (const kind of kinds) {
      await unlink(
        join(
          laneAssetsDir(params.artifactsDir),
          charterExtractionCoverageFilename(kind),
        ),
      ).catch(() => {});
    }
    return { action: "continue", bundle: applied.updated_bundle };
  }
  // Missing or quarantined lane(s): a host turn is still owed — the emitter
  // re-materializes only the missing lanes (completed lane results stay).
  return { action: "return", result: { kind: "charter_extraction", state, bundle } };
}

/**
 * Handle the `charter_comparison_executor` submission-polling block (steps 2–3
 * — the comparison reader). Mirrors the charter-extraction branch:
 *   - a pending `charter_comparison` lane submission → assemble + pre-check it
 *     via the preferred executor (ingest), then `continue`;
 *   - otherwise, when the register is NOT `comparison_pending` → `run_omit`;
 *   - a `comparison_pending` register with no submission yet → `return` the host
 *     step that renders the comparison prompt.
 */
export async function handleCharterComparisonBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<CharterComparisonBranchResult> {
  return runOmittableGate<unknown, "charter_comparison">(
    {
      kind: "charter_comparison",
      lane: GATE_LANES.charter_comparison,
      schema: LANE_SUBMISSION_SCHEMAS[GATE_LANES.charter_comparison]!,
      apply: applyByPath("charter_comparison_executor", "charterComparisonSubmissionPath"),
      shouldOmit: charterComparisonOmits,
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Handle the `charter_fidelity_executor` submission-polling block (step 4 — the
 * separate fidelity lane). Same three arms as the comparison branch, keyed on
 * `fidelity_pending`.
 */
export async function handleCharterFidelityBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<CharterFidelityBranchResult> {
  return runOmittableGate<unknown, "charter_fidelity">(
    {
      kind: "charter_fidelity",
      lane: GATE_LANES.charter_fidelity,
      schema: LANE_SUBMISSION_SCHEMAS[GATE_LANES.charter_fidelity]!,
      apply: applyByPath("charter_fidelity_executor", "charterFidelitySubmissionPath"),
      shouldOmit: charterFidelityOmits,
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Handle the `charter_clarification_executor` obligation (Phase D triangulation
 * loop). Mirrors the charter-extraction branch, but the loop is DETERMINISTIC — the
 * executor assembles asked/banked from the Phase-C `charter_register` deltas, so the
 * host turn only surfaces the VOI-ranked interactive queue for relay:
 *   - a pending `charter_clarification` lane submission (host answers) → assemble via
 *     the deterministic runner, then `continue`;
 *   - a `shallow` ceiling OR zero attention → `run_omit` (the runner writes the
 *     register autonomously — every question banks as a finding, no host turn);
 *   - a `deep`/`deepest` ceiling WITH attention > 0 that has NOT yet produced a
 *     register → `run_omit` first to COMPUTE the loop (partition/rank/gate/split);
 *   - once the register exists with ≥1 interactive `asked` question and no answers
 *     yet → `return` the host step that relays the VOI queue.
 */
export async function handleCharterClarificationBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<CharterClarificationBranchResult> {
  return runOmittableGate<unknown, "charter_clarification">(
    {
      kind: "charter_clarification",
      lane: GATE_LANES.charter_clarification,
      schema: LANE_SUBMISSION_SCHEMAS[GATE_LANES.charter_clarification]!,
      apply: applyByPath("charter_clarification_executor", "clarificationAnswersPath"),
      // The omit predicate is single-sourced with the plan draw's classifier
      // (obligationPolicy.ts) — the two draws must agree on the boundary.
      shouldOmit: charterClarificationOmits,
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Handle the `systemic_challenge_executor` obligation (Phase E — the second-order
 * adversary decision-challenge pass). Mirrors the charter-clarification branch:
 *   - a pending `systemic_challenge` lane submission (an adversary round's findings) →
 *     fold it via the deterministic runner, then `continue`;
 *   - a `shallow` ceiling → `run_omit` (the runner writes an omitted register
 *     autonomously, no host turn);
 *   - a `deep`/`deepest` ceiling that has NOT yet produced a register → `run_omit`
 *     first to compute the metrics digest + open the loop;
 *   - once the register exists and has NOT converged → `return` the host step that
 *     dispatches the next adversary round.
 * A converged register satisfies the obligation, so this branch is never reached for
 * it (the priority scan skips a satisfied obligation).
 */
export async function handleSystemicChallengeBranch(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "scopeIndexMemo">,
  bundle: ArtifactBundle,
  state: AuditState,
  tx: FoldTransaction,
): Promise<SystemicChallengeBranchResult> {
  const lane = systemicChallengeLane(bundle.systemic_challenge?.rounds ?? []);
  return runOmittableGate<unknown, "systemic_challenge">(
    {
      kind: "systemic_challenge",
      lane,
      // Bound to THIS run's repository, not the bare shape: an improvement that
      // names no real component is REFUSED here — the one boundary that
      // quarantines the submission, appends the ledger event, and hands the
      // adversary a reason it can act on. Accepting it and deleting it in the
      // fold emptied the round, and an emptied round reads as a quiet one.
      schema: systemicChallengeSchemaForBundle(bundle),
      apply: (_value, path, p, foldBundle, staged) =>
        runAuditStepUnlocked(
          {
            root: p.root,
            sourceRoot: requireSourceRoot(p),
            artifactsDir: p.artifactsDir,
            preferredExecutor: "systemic_challenge_executor",
            systemicChallengePath: path,
            // Bind bytes to the issued round: replay of one staged result must not consume another check.
            systemicChallengeSubmissionHash: staged.contentHash === undefined
              ? undefined
              : hashContent(`${lane}\n${staged.contentHash}`),
            scopeIndexMemo: p.scopeIndexMemo,
          },
          foldBundle,
        ),
      // Single-sourced with the plan draw's classifier (obligationPolicy.ts).
      shouldOmit: systemicChallengeOmits,
    },
    params,
    bundle,
    state,
    tx,
  );
}

/**
 * Execute one deterministic audit step and record its progress. Throws (with
 * cause) if the executor fails, preserving the existing throw-with-cause
 * pattern. `index` is the 0-based deterministic-dispatch ordinal of this fold
 * call, surfaced as the 1-based `iteration` in the
 * `deterministic-progress.json` marker a filesystem-watching host reads
 * (semantics stated in the marker-protocol note on the fold driver: under one
 * drain it counts DISPATCHES of this call, no longer outer transitions).
 *
 * The dispatch is `runSingleAdvanceStep` on the fold's CARRIED bundle — one
 * step, no lock (the fold holds the one lock), no persist (the fold commits
 * once), no reload (disk holds the fold's pre-state). Failure attribution is
 * dispatch-local: a single step's failing identity IS its selection, recorded
 * on `failureRef` so the fold's commit-on-throw persists it without a second
 * lock acquisition (the deleted O2 RMW).
 */
export async function executeAndRecord(
  params: Pick<NextStepParams, "root" | "sourceRoot" | "artifactsDir" | "graphLlmEdgeReasoning" | "externalAcquisition" | "autoFix" | "since" | "scopeIndexMemo">,
  analyzers: Record<string, AnalyzerSetting> | undefined,
  decision: ReturnType<typeof decideNextStep>,
  index: number,
  lastSummary: string,
  bundle: ArtifactBundle,
  ctx: {
    failureRef: { value: FailureAttribution };
  },
): Promise<AdvanceAuditResult> {
  try {
    // Write a "started" marker before execution so a host watching the filesystem
    // can tell which executor is active during a long-running step (OBS-0d4c2311).
    const startedAt = new Date().toISOString();
    await writeJsonFile(deterministicProgressPath(params.artifactsDir), {
      iteration: index + 1,
      executor: decision.selected_executor,
      obligation: decision.selected_obligation,
      status: "running",
      started_at: startedAt,
    });
    const result = await runSingleAdvanceStep(bundle, {
      root: requireSourceRoot(params),
      repositoryRoot: params.root,
      artifactsDir: params.artifactsDir,
      analyzers,
      graphLlmEdgeReasoning: params.graphLlmEdgeReasoning,
      externalAcquisition: params.externalAcquisition,
      autoFix: params.autoFix,
      since: params.since,
      // ONE git-index probe per fold (see `ScopeIndexMemo`).
      scopeIndexMemo: params.scopeIndexMemo,
    });
    await writeJsonFile(deterministicProgressPath(params.artifactsDir), {
      iteration: index + 1,
      last_executor: result.selected_executor,
      last_obligation: decision.selected_obligation,
      progress_made: result.progress_made,
      summary: result.progress_summary,
      status: "complete",
      started_at: startedAt,
      timestamp: new Date().toISOString(),
    });
    return result;
  } catch (error) {
    // Dispatch-local attribution: this call ran ONE step, so its selection is
    // the failing identity; `findExecutorFailure` still reads a wrapped
    // `ExecutorFailure` when the runner threw one (a forced nested dispatch's
    // structured error contract survives).
    const failure = findExecutorFailure(error);
    const failedExecutor = failure?.executor ?? decision.selected_executor;
    const failedObligation = failure?.obligation ?? decision.selected_obligation;
    // The fold's commit-on-throw persists this attribution in the SINGLE core
    // commit — the old second lock acquisition here would deadlock against the
    // fold's own hold (`withFileLock` is non-reentrant).
    ctx.failureRef.value = { executor: failedExecutor, obligation: failedObligation };
    const detail = errorMessage(error);
    await writeJsonFile(deterministicProgressPath(params.artifactsDir), {
      iteration: index + 1,
      last_executor: failedExecutor,
      last_obligation: failedObligation,
      // The obligation the fold selected for this dispatch, kept alongside the
      // failing one so the fold position stays reconstructable from the marker.
      selected_executor: decision.selected_executor,
      selected_obligation: decision.selected_obligation,
      prior_summary: lastSummary || null,
      error: detail,
      timestamp: new Date().toISOString(),
    });
    throw new Error(
      `Deterministic executor ${failedExecutor} failed on obligation ${failedObligation} (iteration ${index + 1}, prior progress: ${lastSummary || "none"}): ${detail}`,
      { cause: error instanceof Error ? error : undefined },
    );
  }
}

// ── Cycle guards (kept in audit's Ctx; NOT routed through advance) ─────────────
//
// HANDOFF approach-B: the shared `advance` engine is inherently 0-tolerance (it
// signs `current` at the top of every loop and stops on the FIRST revisit), so it
// cannot express the finalization-cycle tolerance window or the no-metadata-skip
// the hand loop relied on. Approach A collapsed both guards into advance's
// `stateSignature` and false-tripped on a fresh-Linux floor-only chain. So the two
// guards stay HERE, invoked from inside the deterministic-executor obligation, and
// `advance` runs with no `stateSignature` (its `maxTransitions` is the pure
// runaway backstop only).

/**
 * Pre-dispatch no-progress guard (ARC-b8fed771).
 *
 * Runs BEFORE a deterministic executor is dispatched. If the fold is about to
 * re-dispatch the SAME executor for the SAME obligation from an artifact-state
 * signature it has ALREADY dispatched that exact (executor, obligation) pair
 * from this run, the prior dispatch left the content-state unchanged (same
 * signature) — so dispatching it again cannot make progress and would spin.
 * Stop the fold with a terminal step instead of re-dispatching.
 *
 * The dispatch IDENTITY (signature + executor + obligation), not the signature
 * alone, is the recurrence key. A recurring signature across DIFFERENT executors
 * is legitimate: no-op-but-satisfying steps (auto-fix with nothing to fix,
 * syntax-resolution with no errors) leave the artifact content unchanged while
 * still advancing the obligation chain — those must NOT trip the guard. Only a
 * literal re-entry of the same executor on the same unchanged state is the
 * infinite loop this catches.
 *
 * This is the immediate-recurrence complement to `checkFinalizationCycle` (the
 * post-dispatch tolerance-based thrash detector across many executors): this
 * guard refuses to re-enter the SAME executor on a state it already failed to
 * advance, rather than waiting for the tolerance window to fill. Returns a
 * terminal-step result when the guard fires, or undefined to proceed.
 *
 * `dispatchedSignatures` is mutated: the current dispatch identity is recorded
 * so a later iteration that returns to this exact (state, executor, obligation)
 * trips the guard.
 */
export async function checkNoProgressBeforeDispatch(ctx: {
  index: number;
  dispatchedSignatures: Set<string>;
  params: Pick<NextStepParams, "artifactsDir" | "root">;
  bundle: ArtifactBundle;
  state: AuditState;
  selectedObligation: string | null | undefined;
  selectedExecutor: string | null | undefined;
}): Promise<TerminalFoldIntent | undefined> {
  const signature = computeArtifactStateSignature(ctx.bundle);
  const dispatchKey = `${signature}|${ctx.selectedExecutor ?? ""}|${ctx.selectedObligation ?? ""}`;
  // "no-metadata" is the pre-artifact bootstrap state (no artifact_metadata yet
  // — e.g. before the first executor stamps any metadata). Many early
  // deterministic steps legitimately dispatch from it before metadata exists, so
  // it is not a no-progress signal; only a real, metadata-bearing signature
  // recurring for the SAME executor means an executor already ran here without
  // changing content.
  if (signature !== "no-metadata" && ctx.dispatchedSignatures.has(dispatchKey)) {
    await writeJsonFile(
      deterministicProgressPath(ctx.params.artifactsDir),
      {
        iteration: ctx.index + 1,
        no_progress_detected: true,
        repeated_obligation: ctx.selectedObligation ?? "unknown",
        repeated_executor: ctx.selectedExecutor ?? "unknown",
        summary:
          "Pre-dispatch no-progress guard: about to re-dispatch " +
          `${ctx.selectedExecutor ?? "an executor"} for obligation ` +
          `${ctx.selectedObligation ?? "unknown"} from an artifact state already ` +
          "dispatched this run without net progress; stopping instead of looping.",
        timestamp: new Date().toISOString(),
      },
    );
    // A terminal INTENT, not the built terminal: `buildTerminalStep` can
    // PROMOTE (which writes outside the dir and removes a complete run's
    // snapshot), so it must run after the fold's commit and outside its hold. The marker above is the in-fold record.
    return {
      kind: "terminal_intent",
      bundle: ctx.bundle,
      state: ctx.state,
      reason:
        "No-progress guard: a deterministic executor was about to re-run on an " +
        "artifact state it already processed this run without changing it " +
        `(obligation ${ctx.selectedObligation ?? "unknown"}, executor ` +
        `${ctx.selectedExecutor ?? "unknown"}). Stopping to avoid an infinite ` +
        "no-progress loop.",
    };
  }
  ctx.dispatchedSignatures.add(dispatchKey);
  return undefined;
}

/**
 * Check for a finalization cycle: when fold transitions outrun distinct artifact
 * states by FINALIZATION_CYCLE_TOLERANCE, the deterministic executors are
 * revisiting states rather than progressing. Returns a terminal-step result
 * when a cycle is detected, or undefined when the run is still progressing.
 */
export async function checkFinalizationCycle(ctx: {
  index: number;
  obligationTrail: string[];
  seenStateSignatures: Set<string>;
  tolerance: number;
  params: Pick<NextStepParams, "artifactsDir" | "root">;
  bundle: ArtifactBundle;
  state: AuditState;
  result: AdvanceAuditResult;
  selectedObligation: string | null | undefined;
}): Promise<TerminalFoldIntent | undefined> {
  ctx.obligationTrail.push(ctx.selectedObligation ?? "unknown");
  ctx.seenStateSignatures.add(computeArtifactStateSignature(ctx.result.updated_bundle));
  if (ctx.index + 1 - ctx.seenStateSignatures.size < ctx.tolerance) {
    return undefined;
  }
  const cycle = Array.from(
    new Set(ctx.obligationTrail.slice(-ctx.tolerance)),
  );
  await writeJsonFile(
    deterministicProgressPath(ctx.params.artifactsDir),
    {
      iteration: ctx.index + 1,
      cycle_detected: true,
      cycling_obligations: cycle,
      summary:
        "Finalization kept revisiting prior artifact states without net " +
        `progress; stopping. Cycling obligations: ${cycle.join(" -> ")}.`,
      timestamp: new Date().toISOString(),
    },
  );
  // Intent, not the built terminal — see checkNoProgressBeforeDispatch.
  return {
    kind: "terminal_intent",
    bundle: ctx.result.updated_bundle,
    state: ctx.result.audit_state,
    reason:
      "Finalization is not converging: deterministic executors kept revisiting " +
      `prior artifact states (${cycle.join(" -> ")}). Review whether these ` +
      "obligations are erroneously invalidating each other.",
  };
}

// ── advance engine binding ────────────────────────────────────────────────────

/**
 * Per-call execution dependencies threaded to every audit obligation executor.
 * Mirrors remediate-code's `RemediateCtx`: the shared engine stays agnostic;
 * audit-code picks its own `Ctx`. The refs carry the fold-local mutable state the
 * hand-rolled `for` loop kept in closures — the analyzer settings a decisions
 * file can update mid-fold, the last progress summary surfaced in the terminal
 * block, and the cycle-guard bookkeeping (transition counter + the no-progress /
 * finalization-cycle sets the two guards mutate).
 */
/** The progress marker a filesystem-watching host reads (see `executeAndRecord`). */
function deterministicProgressPath(artifactsDir: string): string {
  return join(artifactsDir, "steps", "deterministic-progress.json");
}

/** Dispatch-local failure attribution; `null` until a dispatch throws. */
type FailureAttribution = { executor: string | null; obligation: string | null } | null;

interface AuditNextStepCtx {
  params: NextStepParams;
  analyzersRef: { value: Record<string, AnalyzerSetting> | undefined };
  lastSummaryRef: { value: string };
  /**
   * Liveness for the fold's own drain — the interval beat naming the obligation
   * currently executing (started by `runDeterministicForNextStep` around the
   * whole hold). The fold drives the shared engine directly rather than through
   * `advanceAudit`, so it does not inherit that call's heartbeat and would
   * otherwise emit nothing at all for the duration of a long re-extraction
   * cascade — the live 2026-07-17 dogfood case.
   */
  heartbeat?: AdvanceHeartbeat;
  /**
   * 0-based ordinal of DETERMINISTIC DISPATCHES this fold call has made — the
   * guards' `index` and the marker protocol's `iteration` source. Under the
   * one drain (CX-02, constraint-1 re-answer) the guards observe PER DISPATCH:
   * a policy body's transition mints no new artifact state, so it neither
   * counts nor signs. Incremented by `runDeterministicExecutor` after a
   * successful (transitioning) dispatch.
   */
  dispatchOrdinalRef: { value: number };
  /** Pre-dispatch no-progress guard state (ARC-b8fed771): dispatched identities. */
  dispatchedSignatures: Set<string>;
  /** Finalization-cycle guard state: distinct post-execute artifact signatures. */
  seenStateSignatures: Set<string>;
  /** Finalization-cycle guard state: obligation order, for the cycle report. */
  obligationTrail: string[];
  /** The fold's pending side effects, committed once at the boundary. */
  tx: FoldTransaction;
  /**
   * The last carried bundle — what the commit-on-throw persists. Maintained by
   * `trackFoldBundle` on every outcome, because a throw unwinds the engine
   * before it can return its state.
   */
  currentBundleRef: { value: ArtifactBundle };
  /** Dispatch-local failure attribution for the commit-on-throw. */
  failureRef: { value: FailureAttribution };
}

/** The engine state audit folds on: the in-memory CARRIED bundle (never reloaded). */
type AuditEngineState = ArtifactBundle;

/** What a fold obligation can emit: a host step, or a guard's terminal intent. */
type AuditFoldStep = NextStepResult | TerminalFoldIntent;

type AuditObligationDef = ObligationDef<
  AuditEngineState,
  AuditNextStepCtx,
  AuditFoldStep
>;

type AuditOutcome = ObligationOutcome<AuditEngineState, AuditFoldStep>;

/**
 * A deterministic-executor `emit` of a blocked step — the `!progress_made`
 * dead-end the hand loop returned directly from `executeAndRecord`.
 */
function blockedFromResult(result: AdvanceAuditResult): AuditOutcome {
  return {
    kind: "emit",
    step: {
      kind: "blocked",
      state: result.audit_state,
      bundle: result.updated_bundle,
      reason: result.progress_summary,
    },
    // The emit carries the advanced bundle so the fold's single commit
    // persists what this dispatch produced (audit_state included).
    state: result.updated_bundle,
  };
}

/**
 * Run one deterministic executor for the selected obligation, reproducing the
 * hand loop's normal-path arm: the pre-dispatch no-progress guard, then
 * record + dispatch, then the post-dispatch finalization-cycle guard. A guard
 * that fires `emit`s its terminal step (so `advance` returns it); a
 * `!progress_made` dead-end emits a blocked step; otherwise clear dispatch
 * staging and `transition` on the reloaded bundle so the fold continues.
 *
 * The two guards stay HERE (not in `advance.opts.stateSignature`) so the
 * no-metadata-skip and the FINALIZATION_CYCLE_TOLERANCE window are preserved —
 * see the cycle-guard section comment.
 */
async function runDeterministicExecutor(
  bundle: ArtifactBundle,
  ctx: AuditNextStepCtx,
): Promise<AuditOutcome> {
  // Emit-off: the fold's driver emits ONE consolidated staleness record at its
  // boundary (the preserve-list contract), so no in-fold derivation may emit.
  const decision = decideNextStep(bundle, { emitStaleness: false });

  const noProgress = await checkNoProgressBeforeDispatch({
    index: ctx.dispatchOrdinalRef.value,
    dispatchedSignatures: ctx.dispatchedSignatures,
    params: ctx.params,
    bundle,
    state: decision.state,
    selectedObligation: decision.selected_obligation,
    selectedExecutor: decision.selected_executor,
  });
  if (noProgress !== undefined) {
    return { kind: "emit", step: noProgress, state: bundle };
  }

  const result = await executeAndRecord(
    ctx.params,
    ctx.analyzersRef.value,
    decision,
    ctx.dispatchOrdinalRef.value,
    ctx.lastSummaryRef.value,
    bundle,
    ctx,
  );
  ctx.lastSummaryRef.value = result.progress_summary;
  if (!result.progress_made) {
    return blockedFromResult(result);
  }

  const cycle = await checkFinalizationCycle({
    index: ctx.dispatchOrdinalRef.value,
    obligationTrail: ctx.obligationTrail,
    seenStateSignatures: ctx.seenStateSignatures,
    tolerance: FINALIZATION_CYCLE_TOLERANCE,
    params: ctx.params,
    bundle,
    state: decision.state,
    result,
    selectedObligation: decision.selected_obligation,
  });
  if (cycle !== undefined) {
    return { kind: "emit", step: cycle, state: result.updated_bundle };
  }

  // One counted, signed dispatch — the guards' unit (CX-02 constraint 1).
  ctx.dispatchOrdinalRef.value += 1;
  // The IN-MEMORY carry: the dispatch's own updated bundle, fresh identity by
  // construction. A disk reload here would read the fold's pre-state and
  // silently roll back everything the fold has done (persist-once).
  return { kind: "transition", state: result.updated_bundle };
}

/** Adapt only the common outer outcome; handlers retain their lane lifecycle. */
function omittableObligation(
  handler: (
    params: NextStepParams,
    bundle: ArtifactBundle,
    state: AuditState,
    tx: FoldTransaction,
  ) => Promise<
    | CriticalFlowFallbackBranchResult
    | IntentEquivalenceBranchResult
    | CharterExtractionBranchResult
    | CharterComparisonBranchResult
    | CharterFidelityBranchResult
    | CharterClarificationBranchResult
    | SystemicChallengeBranchResult
    | SynthesisNarrativeBranchResult
  >,
): AuditObligationDef["execute"] {
  return async (bundle, ctx): Promise<AuditOutcome> => {
    const state = deriveAuditState(bundle, { emitStaleness: false });
    const branch = await handler(ctx.params, bundle, state, ctx.tx);
    switch (branch.action) {
      case "return":
        return { kind: "emit", step: branch.result, state: bundle };
      case "continue":
        return { kind: "transition", state: branch.bundle };
      case "run_omit":
        return runDeterministicExecutor(bundle, ctx);
    }
  };
}

async function readOptionalJson(artifactsDir: string, file: string): Promise<unknown> {
  try { return await readJsonFile(join(artifactsDir, file)); }
  catch (error) { if (!isFileMissingError(error)) throw error; }
}

function emitCalibration(bundle: ArtifactBundle, request: AnalyzerCalibrationRequest): AuditOutcome {
  return { kind: "emit", step: { kind: "analyzer_calibration", state: deriveAuditState(bundle, { emitStaleness: false }), bundle, request }, state: bundle };
}

// Host-selection is a next-step feature. The low-level deterministic plan
// does not acquire host selection/calibration responses.
const HOST_CALIBRATION_OBLIGATION = "analyzer_calibration_current";
const HOST_SELECTION_OBLIGATION_ORDER = PRIORITY.flatMap(id =>
  id === "external_analyzers_current" ? [id, HOST_CALIBRATION_OBLIGATION] : [id]);

type CalibrationInputs = { selection: unknown; receipt: unknown };

// sites-pinned: none - Test-suite reduction removed the bound test.
async function measureCalibrationIndex(bundle: ArtifactBundle, params: NextStepParams, attempt?: string) {
  const scope = reviewSourceScope(bundle);
  const files = [...new Set([...scope.allowedSourcePaths, ...scope.allowedContractPaths])]
    .map(path => ({ path, fingerprint: scope.files.get(path)!.hash! }));
  const { indexed, graphSha256, graphIndexError } =
    await publishAuditEvidenceGraph(params.artifactsDir, requireSourceRoot(params), files, undefined, true, attempt);
  if (indexed && graphSha256) return { status: "success" as const, index_sha256: graphSha256 };
  if (graphIndexError) return { status: "failed" as const, error: graphIndexError };
  return { status: "not_resolved" as const, error: "No eligible local Codebase Memory executable was configured or found." };
}

function calibrationObligation(inputs: CalibrationInputs): AuditObligationDef {
  const requests = new WeakMap<ArtifactBundle, { selection: unknown; request: AnalyzerCalibrationRequest }>();
  const requestFor = (bundle: ArtifactBundle) => {
    const cached = requests.get(bundle);
    if (cached && cached.selection === inputs.selection) return cached.request;
    const request = analyzerCalibrationRequest(bundle, inputs.selection);
    requests.set(bundle, { selection: inputs.selection, request });
    return request;
  };
  return {
    id: HOST_CALIBRATION_OBLIGATION,
    derive(bundle) {
      if (!bundle.external_analyzer_acquisition?.enabled ||
          bundle.review_tooling_qualification || bundle.audit_state?.status === "complete") return "satisfied";
      if (!bundle.external_analyzer_acquisition.codebase_memory) return "missing";
      const receipt = currentAnalyzerCalibration(inputs.receipt, requestFor(bundle));
      return receipt && !receipt.decisions.some(row => row.action === "retry") ? "satisfied" : "missing";
    },
    async execute(bundle, ctx) {
      const { artifactsDir, externalAcquisition } = ctx.params;
      const acquisitionFile = "external_analyzer_acquisition.json";
      const active = bundle.external_analyzer_acquisition!;
      if (!active.codebase_memory) {
        const codebase_memory = await measureCalibrationIndex(bundle, ctx.params);
        const updated = { ...bundle, external_analyzer_acquisition: { ...active, codebase_memory } };
        updated.artifact_metadata = computeArtifactMetadata(updated,
          bundle.artifact_metadata ?? computeArtifactMetadata(bundle), [acquisitionFile]);
        return emitCalibration(updated, requestFor(updated));
      }
      const request = requestFor(bundle);
      const file = "analyzer-calibration.json";
      const lane = GATE_LANES.analyzer_calibration;
      const incoming = await consumeObjectSubmission(artifactsDir, lane, ctx.tx);
      if (incoming.status === "ok") {
        const answer = currentAnalyzerCalibration(incoming.value, request);
        if (answer) {
          const retries = answer.decisions.filter(row => row.action === "retry");
          const affected = retries.map(row => row.tool);
          if (affected.length > 0) {
            if (!externalAcquisition) throw new Error("Analyzer calibration requires acquisition options.");
            const existingRuntimes = {
              ...Object.fromEntries(request.runtimes),
              ...analyzerRuntimeOverrides(answer.decisions),
            };
            const registered = request.tools.filter(tool => tool.runner === "registered" && affected.includes(tool.tool)).map(tool => tool.tool);
            const next = registered.length
              ? await runExternalAnalyzerAcquisitionExecutor(
                bundle, requireSourceRoot(ctx.params), { ...externalAcquisition, existingRuntimes }, registered)
              : { updated: { ...bundle, external_analyzer_acquisition: { ...active } }, artifacts_written: [acquisitionFile] };
            const marker = next.updated.external_analyzer_acquisition!;
            marker.codebase_memory = affected.includes(CODEBASE_MEMORY)
              ? await measureCalibrationIndex(next.updated, ctx.params, request.input_sha256)
              : active.codebase_memory;
            marker.calibration_retries = [...(marker.calibration_retries ?? []), {
              input_sha256: request.input_sha256, at: marker.generated_at ?? new Date().toISOString(),
              tools: retries.map(({ tool, coverage, reason, existing_executable, local_rules, change }) => {
                const measured = marker.tool_statuses.find(row => row.tool === tool);
                return { tool, coverage, reason,
                  status: tool === CODEBASE_MEMORY ? marker.codebase_memory?.status : measured?.status,
                  version: measured?.version, existing_executable, local_rules, change };
              }),
            }];
            next.updated.artifact_metadata = computeArtifactMetadata(
              next.updated, bundle.artifact_metadata ?? computeArtifactMetadata(bundle), next.artifacts_written,
            );
            markSubmissionApplied(ctx.tx, incoming.path);
            return emitCalibration(next.updated, requestFor(next.updated));
          }
          await writeJsonFile(join(artifactsDir, file), answer);
          inputs.receipt = answer;
          markSubmissionApplied(ctx.tx, incoming.path);
          return { kind: "transition", state: bundle };
        } else {
          const quarantine = await quarantineSubmissionFile(artifactsDir, incoming.path, lane);
          await recordLaneOutcome(artifactsDir, lane, {
            kind: "rejected", issueCode: "submission_contract_invalid",
            message: "Calibrate each listed tool exactly once, including supplemental checks and Codebase Memory. Accept only verified coverage or explicitly record a partial or complete failure; retry only after a changed input. An identical runtime and recorded change cannot be retried twice." + quarantineSurvivalNote(quarantine),
          });
          return emitCalibration(bundle, request);
        }
      } else {
        return emitCalibration(bundle, request);
      }
    },
  };
}

/**
 * Build the audit obligation definitions in shared priority order, with the host-only calibration gate when enabled. Each `execute`
 * relocates the corresponding arm of the hand-rolled `for` loop:
 * deterministic executors `transition` (fold), host-delegation / dispatch /
 * terminal points `emit` the host-actionable step. Deterministic selection stays single-sourced
 * (`deriveObligationState` reads `deriveAuditState`, and `decideNextStep` resolves
 * the executor for the selected id), so the obligation list cannot drift from the
 * priority scan it mirrors.
 */
export function buildAuditObligations(
  calibration?: CalibrationInputs,
): AuditObligationDef[] {
  // One memo per registry construction, shared by every def in it. Scoped to
  // the call so it dies with the fold it was built for, and keyed on bundle
  // identity so it cannot outlive a transition.
  const cache = new WeakMap<ArtifactBundle, AuditState>();

  // The 13 BESPOKE per-obligation host-boundary policy bodies — the content
  // the one registry carries beyond its PRIORITY-derived skeleton. Their
  // branch predicates are single-sourced with the plan draw's classifier
  // (`obligationPolicy.ts`), so the two draws agree on WHERE the boundary is;
  // what only this draw may do is CONSUME (stage/apply/quarantine) and EMIT.
  //
  // Every `emit` carries `state:` — the engine persists the outcome's state at
  // the fold's single commit, so an emit that advanced the bundle and omitted
  // it would silently roll its own work back. Every `transition` carries the
  // handler's returned bundle (an in-memory carry, never a disk reload).
  const bespoke: Readonly<Record<string, AuditObligationDef["execute"]>> = {
    // External analyzers: the Item B consent fold runs FIRST — applicable
    // consent-gated candidates with no recorded decision surface ONE batched
    // operator offer (or consume the arrived decisions file), and only then
    // does the deterministic acquisition executor run.
    external_analyzers_current: async (bundle, ctx): Promise<AuditOutcome> => {
      const state = deriveAuditState(bundle, { emitStaleness: false });
      if (ctx.params.externalAcquisition?.hostSelection) {
        const request = analyzerSelectionRequest(bundle, requireSourceRoot(ctx.params), ctx.params.analyzers);
        const storedPath = join(ctx.params.artifactsDir, "analyzer-selection.json");
        let selection;
        try { selection = currentAnalyzerSelection(await readJsonFile(storedPath), request, "persisted"); }
        catch (error) { if (!isFileMissingError(error)) throw error; }
        if (!selection) {
          const lane = GATE_LANES.analyzer_selection;
          const incoming = await consumeObjectSubmission(ctx.params.artifactsDir, lane, ctx.tx);
          if (incoming.status === "ok") {
            selection = currentAnalyzerSelection(incoming.value, request, "incoming");
            if (selection) {
              await writeJsonFile(storedPath, selection);
              markSubmissionApplied(ctx.tx, incoming.path);
            } else {
              const quarantine = await quarantineSubmissionFile(ctx.params.artifactsDir, incoming.path, lane);
              await recordLaneOutcome(ctx.params.artifactsDir, lane, {
                kind: "rejected", issueCode: "submission_contract_invalid",
                message: "Selection must name every offered tool exactly once and match the current intake fingerprint. Use a unique descriptive label, not a registered analyzer or Codebase Memory ID, for each separately authorized supplemental invocation." + quarantineSurvivalNote(quarantine),
              });
            }
          }
          if (!selection) return { kind: "emit", step: { kind: "analyzer_selection", state, bundle, request }, state: bundle };
        }
        if (calibration) calibration.selection = selection;
        ctx.params.externalAcquisition.existingRuntimes = analyzerRuntimeOverrides(selection.decisions);
        const skipped = Object.fromEntries(selection.decisions.filter(row => row.action === "omit").map(row => [row.tool, "skip" as const]));
        ctx.analyzersRef.value = { ...ctx.params.analyzers, ...skipped };
        ctx.params.externalAcquisition.analyzers = { ...ctx.params.externalAcquisition.analyzers, ...skipped };
      }
      const branch = await handleAnalyzerConsentBranch(
        ctx.params,
        bundle,
        state,
        ctx.analyzersRef,
        ctx.tx,
      );
      if (branch.action === "return") {
        return { kind: "emit", step: branch.result, state: bundle };
      }
      if (branch.action === "continue") {
        return { kind: "transition", state: bundle };
      }
      return runDeterministicExecutor(bundle, ctx);
    },
    // Critical-flow fallback: when deterministic flow inference fell below the
    // confidence bar, apply the host submission against the carried bundle or
    // emit the host step. No autonomous omit — the host is always available to
    // author the enrichment.
    critical_flow_fallback_current: omittableObligation(handleCriticalFlowFallbackBranch),
    // Graph enrichment: poll the analyzer-decision / edge-reasoning lane
    // artifacts first (emit a host step when one is needed), otherwise run the
    // deterministic enrichment executor.
    graph_enrichment_current: async (bundle, ctx): Promise<AuditOutcome> => {
      const state = deriveAuditState(bundle, { emitStaleness: false });
      const branch = await handleGraphEnrichmentBranch(
        ctx.params,
        bundle,
        state,
        ctx.analyzersRef,
        ctx.tx,
      );
      if (branch.action === "return") {
        return { kind: "emit", step: branch.result, state: bundle };
      }
      if (branch.action === "continue") {
        return { kind: "transition", state: branch.bundle };
      }
      return runDeterministicExecutor(bundle, ctx);
    },
    // Confirmation consumes prepared evidence without requiring a separate mode.
    intent_checkpoint_current: async (bundle): Promise<AuditOutcome> => ({
      kind: "emit",
      step: { kind: "confirm_intent", state: deriveAuditState(bundle, { emitStaleness: false }), bundle },
      state: bundle,
    }),
    // DD-9 intent-equivalence gate: consume a judge verdict (validated +
    // quarantined-loudly), resolve the deterministic arms in-fold, or emit the
    // bounded prose-equivalence judge step.
    intent_equivalence_current: omittableObligation(handleIntentEquivalenceBranch),
    // Charter extraction (Phase C): consume the lane submissions (ingest+gate),
    // omit at a shallow ceiling, or emit the host charter-extraction step.
    charter_extraction_current: omittableObligation(handleCharterExtractionBranch),
    // Charter comparison (steps 2–3): consume the comparison submission, settle
    // deterministically when the register is not comparison_pending, or emit the
    // comparison reader's host step.
    charter_comparison_current: omittableObligation(handleCharterComparisonBranch),
    // Charter fidelity (step 4): the separate lane's verdicts, or the settle.
    charter_fidelity_current: omittableObligation(handleCharterFidelityBranch),
    // The two design-review passes share one submission-poll handler (it
    // resolves which pass remains).
    design_review_contract_completed: (bundle, ctx) =>
      runDesignReviewObligation(bundle, ctx),
    design_review_conceptual_completed: (bundle, ctx) =>
      runDesignReviewObligation(bundle, ctx),
    // Charter clarification (Phase D triangulation loop).
    charter_clarification_current: omittableObligation(handleCharterClarificationBranch),
    // Systemic challenge (Phase E decision-challenge).
    systemic_challenge_current: runSystemicChallengeObligation,
    // The audit-task dispatch obligation maps to the host-delegation
    // semantic_review_executor (no deterministic runner) → host review.
    audit_tasks_completed: (bundle, ctx) => runHostDelegationObligation(bundle, ctx),
    // Synthesis narrative: consume the narrative lane; emit the host step when
    // narrative is enabled and not yet supplied, otherwise the deterministic
    // omit runs (fold on).
    synthesis_narrative_current: omittableObligation(handleSynthesisNarrativeBranch),
  };

  // The registry's membership and order DERIVE from PRIORITY — never a second
  // hand-enumerated list, so an id cannot be in the scan and absent from the
  // registry (this derivation dissolved the fold-array⇄PRIORITY sync tests).
  // `deriveAuditState` never emits it, so its derive is always satisfied.
  for (const id of Object.keys(bespoke)) {
    if (!PRIORITY.includes(id)) {
      throw new Error(
        `buildAuditObligations: bespoke policy body for "${id}" names an id absent from PRIORITY — the registry derives from PRIORITY, so this body could never run`,
      );
    }
  }
  const order = calibration ? HOST_SELECTION_OBLIGATION_ORDER : PRIORITY;
  return order.map((id) => {
    if (calibration && id === HOST_CALIBRATION_OBLIGATION) return calibrationObligation(calibration);
    return {
      id,
      derive: deriveObligationState(id, cache),
      execute: bespoke[id] ?? runDeterministicExecutor,
    };
  });
}

/** Shared design-review-pass executor (both pass obligations route here). */
async function runDesignReviewObligation(
  bundle: ArtifactBundle,
  ctx: AuditNextStepCtx,
): Promise<AuditOutcome> {
  const state = deriveAuditState(bundle, { emitStaleness: false });
  const branch = await handleDesignReviewBranch(ctx.params, bundle, state, ctx.tx);
  if (branch.action === "return") {
    // The handler's carried bundle rides BOTH the step (the renderer reads the
    // rejection notes off it) and the emit's state (the commit persists them).
    return { kind: "emit", step: branch.result, state: branch.result.bundle };
  }
  return { kind: "transition", state: branch.bundle };
}

async function runSystemicChallengeObligation(bundle: ArtifactBundle, ctx: AuditNextStepCtx): Promise<AuditOutcome> {
  const state = deriveAuditState(bundle, { emitStaleness: false });
  const branch = await handleSystemicChallengeBranch(ctx.params, bundle, state, ctx.tx);
  if (branch.action === "continue") return { kind: "transition", state: branch.bundle };
  if (branch.action === "run_omit") return runDeterministicExecutor(bundle, ctx);
  // Both lane types retain their normal input bindings and submission paths.
  // Import ordinary submissions already received; a partial workload does not
  // prevent the adversary's next round from being issued.
  if (!bundle.review_plan) return { kind: "emit", step: branch.result, state: bundle };
  const { carried, questionReview } = await prepareQuestionDispatch(bundle, ctx);
  return {
    kind: "emit", state: carried,
    step: { ...branch.result, state: deriveAuditState(carried, { emitStaleness: false }), bundle: carried, questionReview },
  };
}

async function runHostDelegationObligation(bundle: ArtifactBundle, ctx: AuditNextStepCtx): Promise<AuditOutcome> {
  const { carried, questionReview } = await prepareQuestionDispatch(bundle, ctx);
  return questionReview ? { kind: "emit", step: questionReview, state: carried }
    : { kind: "transition", state: carried };
}

async function prepareQuestionDispatch(bundle: ArtifactBundle, ctx: AuditNextStepCtx): Promise<{
  carried: ArtifactBundle; questionReview?: QuestionReviewStep;
}> {
  const sourceRoot = requireSourceRoot(ctx.params);
  const cycle = await deriveQuestionCycleUnlocked({
    root: ctx.params.root, sourceRoot, artifactsDir: ctx.params.artifactsDir, bundle,
  });
  const carried = { ...bundle, question_cycle: cycle };
  if (bundle.audit_findings !== undefined && !(await hasCurrentQuestionReport(ctx.params.artifactsDir))) {
    // A new accepted answer may not change plan membership or source revision.
    // Re-synthesize rather than repeatedly presenting a no-longer-current pair.
    delete carried.audit_findings;
    delete carried.audit_report;
    delete carried.synthesis_narrative;
  }
  if (cycle.pending.length === 0) return { carried };
  const pendingIds = new Set(cycle.pending.map(({ assignment }) => assignment.assignment_id));
  const pendingIssues = cycle.issues.filter(issue => pendingIds.has(issue.assignment_id));
  const rejections = pendingIssues.slice(0, 8)
    .map(issue => ({ assignmentId: issue.assignment_id, guidance: issue.reason }));
  const published = await publishAuditQuestionWorkload({
    root: ctx.params.root, sourceRoot, artifactsDir: ctx.params.artifactsDir, runId: cycle.runId, bindings: cycle.pending,
    inventoryOmissionCount: bundle.review_plan?.omissions.length,
    graph: bundle.graph_bundle,
    acquisition: bundle.external_analyzer_acquisition,
  });
  return {
    carried,
    questionReview: { kind: "question_review", state: deriveAuditState(carried, { emitStaleness: false }), bundle: carried,
      runId: cycle.runId, workloadPath: published.workload_path, routingPath: published.routing_path,
      graphIndexFailed: published.workload.graph_index_failed, pendingCount: cycle.pending.length,
      rejectedCount: pendingIssues.length, rejections },
  };
}

/**
 * Wrap each obligation so the fold's CURRENT carried bundle is always
 * observable on the ctx — the commit-on-throw path persists it, and a throw
 * unwinds the engine before it can return its state. Single point of truth so
 * a new obligation cannot forget to track. (The dispatch ordinal the guards
 * read is counted at the dispatch site, `runDeterministicExecutor` — a policy
 * transition mints no new artifact state, so it does not count.)
 */
function trackFoldBundle(obligations: AuditObligationDef[]): AuditObligationDef[] {
  return obligations.map((obligation) => ({
    ...obligation,
    execute: async (bundle: ArtifactBundle, ctx: AuditNextStepCtx) => {
      if (bundle.review_tooling_qualification) assertQualifiedReviewObligation(obligation.id);
      // Liveness for the LONG deterministic drain (the >2min stale-artifact
      // re-extraction next-step that blew a caller timeout with no output). The
      // per-execution label is set HERE because this is the one place every fold
      // execution passes through, whatever it dispatches; `runSingleAdvanceStep`
      // then refines it to the selected obligation once the engine has picked
      // one, so a beat is never unattributed. `advanceAudit`'s heartbeat already
      // covers the un-forced `advanceAudit` path; the fold drives the shared
      // engine directly and so owns its own.
      ctx.heartbeat?.setLabel(obligation.id);
      const startedAt = Date.now();
      try {
        const outcome = await obligation.execute(bundle, ctx);
        if (outcome.kind === "transition") {
          ctx.currentBundleRef.value = outcome.state;
        } else if (outcome.state !== undefined) {
          ctx.currentBundleRef.value = outcome.state;
        }
        return outcome;
      } finally {
        foldHeartbeatRecord(obligation.id, Date.now() - startedAt);
      }
    },
  }));
}

/**
 * One JSONL line naming an obligation the fold finished executing and how long
 * it took. Written to stderr beside the interval beat (same channel and shape as
 * `progress_heartbeat`, so one reader consumes both) and to the fold's run log
 * via its own logger when one is attached.
 */
function foldHeartbeatRecord(obligation: string, durationMs: number): void {
  process.stderr.write(
    JSON.stringify({
      kind: "progress_heartbeat",
      phase: obligation,
      duration_ms: durationMs,
      ts: new Date().toISOString(),
    }) + "\n",
  );
}

// ── Coordinator ───────────────────────────────────────────────────────────────

/**
 * Drive the deterministic fold for one `next-step` call.
 *
 * Structure mirrors remediate-code's `decideNextStepLoop` (the proven engine
 * consumer): source-integrity refresh under the hold, then the shared
 * `advance` running audit's `PRIORITY`
 * obligations. Each deterministic executor `transition`s (folding the whole chain
 * into one host round-trip); host-delegation / dispatch / terminal obligations
 * `emit` the host-actionable step.
 *
 * Cycle detection stays in audit's `Ctx` (the pre-dispatch no-progress guard +
 * the FINALIZATION_CYCLE_TOLERANCE finalization-cycle guard, both invoked from
 * inside `runDeterministicExecutor`), NOT in `advance.opts.stateSignature` — the
 * shared engine is inherently 0-tolerance and cannot express the tolerance window
 * or the no-metadata-skip (HANDOFF approach B). `advance`'s `maxTransitions` is
 * left as its pure runaway backstop. A `step === null` result (no actionable
 * obligation, e.g. synthesis flipped the state to complete) resolves to the
 * terminal step (`complete` when a report is rendered, else blocked).
 */
export async function runDeterministicForNextStep(
  params: NextStepParams,
): Promise<NextStepResult & { readonly sourceRoot: string }> {
  // Only explicit deadlines survive across calls. A synthesized budget belongs to
  // this invocation, even when the caller reuses its original options object.
  const deadline = params.deadline ?? params.externalAcquisition?.deadline ?? { at: Date.now() + params.timeoutMs };
  params = {
    ...params,
    deadline,
    ...(params.externalAcquisition ? { externalAcquisition: { ...params.externalAcquisition, deadline } } : {}),
  };
  // The heartbeat wraps the WHOLE call, throw path included: a drain that dies
  // halfway is exactly when a caller most needs to know how far it got, and the
  // interval beat has no other owner on this path (the fold drives the shared
  // engine directly rather than through `advanceAudit`).
  const heartbeat = startAdvanceHeartbeat();
  try {
    const result = await runDeterministicFold(params, heartbeat);
    // The fold resolved the run's snapshot under its hold; the emission renders
    // every packet and workload from the same tree.
    return { ...result, sourceRoot: requireSourceRoot(params) };
  } finally {
    heartbeat.stop();
  }
}

async function runDeterministicFold(
  params: NextStepParams,
  heartbeat: AdvanceHeartbeat,
): Promise<NextStepResult> {
  // THE fold's one git-index probe cache (`ScopeIndexMemo`). It is created here
  // and held on `params` — the object every dispatch path already shares, the
  // gate handlers included — so one `next-step` call spawns `git` once rather
  // than once per obligation execution.
  params.scopeIndexMemo = {};
  const analyzersRef: { value: Record<string, AnalyzerSetting> | undefined } = {
    value: params.analyzers,
  };

  const ctx: AuditNextStepCtx = {
    params,
    analyzersRef,
    lastSummaryRef: { value: "" },
    heartbeat,
    dispatchOrdinalRef: { value: 0 },
    dispatchedSignatures: new Set<string>(),
    seenStateSignatures: new Set<string>(),
    obligationTrail: [],
    tx: createFoldTransaction(),
    currentBundleRef: { value: {} },
    failureRef: { value: null },
  };

  // ONE hold, ONE core commit (CX-02 constraint 3): the whole drain runs under
  // a single artifact-tree lock, carries its bundle in memory, and lands ONE
  // authoritative core write at the boundary — on EVERY exit, the throw path
  // included (a persist only on success would drop the failure attribution the
  // recovery path reads). Non-core writes (markers, handoff, quarantine, the
  // durable analyzer stores) stay mid-fold by design: the delivered property
  // is one CORE write boundary, not one persist boundary.
  resetStalenessDedup();
  const foldLogger = new RunLogger(join(params.artifactsDir, "run.log.jsonl"), {
    enabled: true,
  });
  const outcome = await withArtifactTreeHold(
    params.artifactsDir,
    foldLogger,
    async (assertOwnership) => {
      // CX-02 hold measurement: time the IN-HOLD span (acquire→release, this
      // callback), and record the engine's own charged-execution count. The
      // `finally` below runs on the throw path too, still under the hold.
      const holdStartMs = Date.now();
      let chargedExecutions: number | undefined;
      let intakeExecutions = 0;
      await recoverFoldReceipt(params.artifactsDir, assertOwnership);
      let startBundle = await loadArtifactBundle(params.artifactsDir, {});
      if (startBundle.review_plan && startBundle.audit_state?.status !== "complete") {
        // Read the historical binding; never acquire a replacement snapshot,
        // mutate the legacy review, or admit another legacy host lane here.
        params.sourceRoot = await readRunSourceRoot(params.root, params.artifactsDir);
        await recoverStagedSubmissions(params.artifactsDir);
        return { state: startBundle, step: { kind: "charter_extraction" as const,
          state: deriveAuditState(startBundle, { emitStaleness: false }), bundle: startBundle }, executions: 0 };
      }
      if (startBundle.review_tooling_qualification) {
        if (params.since !== undefined || params.autoFix?.enabled !== undefined || params.autoFix?.dryRun) {
          throw new Error("Qualified question review cannot change source scope or formatting consent.");
        }
        params.sourceRoot = await readRunSourceRoot(params.root, params.artifactsDir);
        await assertQualifiedReviewStillCurrent(startBundle, params.sourceRoot, params.scopeIndexMemo);
        // A verified review can resume its interrupted report synthesis only.
        await recoverStagedSubmissions(params.artifactsDir, lane => lane === GATE_LANES.synthesis_narrative);
      } else {
        await recoverStagedSubmissions(params.artifactsDir);
        params.sourceRoot = await ensureRunSourceRoot(params.root, params.artifactsDir);
      }
      const previousConsent = await readRunConsentUnlocked(params.root, params.artifactsDir);
      if (params.since !== undefined) {
        params.since = await resolveRunSince(params.root, params.artifactsDir, params.since);
      } else {
        params.since = await lookupRunSince(params.artifactsDir);
      }
      const consent = params.autoFix?.enabled === undefined && !params.autoFix?.dryRun
        ? previousConsent
        : await updateRunConsentUnlocked(params.root, params.artifactsDir, {}, params.autoFix?.enabled, params.autoFix?.dryRun);
      if (params.externalAcquisition?.enabled) applyRunConsent(params.externalAcquisition, consent);
      params.autoFix = { enabled: consent.auto_fix, dryRun: consent.dry_run };
      // Consent is written before the fold. Reconcile against its current
      // value even when an interruption already persisted the grant.
      if (consent.auto_fix && !consent.dry_run && startBundle.audit_state?.status !== "complete" &&
          !startBundle.review_tooling_qualification && autoFixSkippedWithoutGrant(startBundle.auto_fixes_applied)) {
        delete startBundle.auto_fixes_applied;
      }
      ctx.currentBundleRef.value = startBundle;
      let committing = false;
      try {
        // Check the same frozen read set that the active review stage uses.
        // Before question planning, deep charter lanes also bind admitted source.
        if (!startBundle.review_tooling_qualification && startBundle.audit_state?.status !== "complete" && startBundle.repo_manifest) {
          let admittedFiles: string[] = [];
          if (startBundle.review_plan) {
            const scope = reviewSourceScope(startBundle);
            admittedFiles = [...new Set([...scope.allowedSourcePaths, ...scope.allowedContractPaths])];
          } else if (ceilingRequestsCharters(resolveCharterCeiling(startBundle.intent_checkpoint))) {
            const { memberPaths, docPaths } = charterPacketReadSet(startBundle);
            admittedFiles = [...memberPaths, ...docPaths];
          }
          if (admittedFiles.length > 0) {
            const integrity = await checkFileIntegrity(requireSourceRoot(params), startBundle.repo_manifest, admittedFiles);
            if (!integrity.is_clean) {
              if (startBundle.review_plan && startBundle.scope?.mode === "full" &&
                  (integrity.missing_files.length || integrity.io_errors.length)) {
                throw new Error("Full file inspection is blocked by unreadable frozen files: " +
                  [...integrity.missing_files, ...integrity.io_errors].sort().join(", ") +
                  ". Restore access to this frozen snapshot before continuing; its admitted scope was not reduced.");
              }
              process.stderr.write(
                `[audit-code] nextStep: integrity check - ${integrity.changed_files.length} changed, ` +
                `${integrity.missing_files.length} missing, ${integrity.io_errors.length} io-error(s); re-running intake.\n`,
              );
              intakeExecutions = 1;
              const refreshed = await runSingleAdvanceStep(startBundle, {
                root: requireSourceRoot(params), repositoryRoot: params.root, artifactsDir: params.artifactsDir,
                preferredExecutor: "intake_executor", scopeIndexMemo: params.scopeIndexMemo,
                runLogger: foldLogger, heartbeat,
              });
              startBundle = refreshed.updated_bundle;
              ctx.currentBundleRef.value = startBundle;
            }
          }
        }
        // The historical charter is evidence for the same purpose mapper, not
        // authorization to revisit the retired charter comparison graph.
        if (startBundle.audit_state?.status !== "complete" &&
            startBundle.charter_register && startBundle.intent_checkpoint && startBundle.repo_manifest) {
          return { state: startBundle, step: { kind: "charter_extraction" as const,
            state: deriveAuditState(startBundle, { emitStaleness: false }), bundle: startBundle }, executions: 0 };
        }
        const calibration = params.externalAcquisition?.hostSelection &&
            !startBundle.review_tooling_qualification && startBundle.audit_state?.status !== "complete"
          ? {
              selection: await readOptionalJson(params.artifactsDir, "analyzer-selection.json"),
              receipt: await readOptionalJson(params.artifactsDir, "analyzer-calibration.json"),
            }
          : undefined;
        const engineOutcome = await advance(
          {
            priority: calibration ? HOST_SELECTION_OBLIGATION_ORDER : PRIORITY,
            obligations: trackFoldBundle(buildAuditObligations(calibration)),
          },
          startBundle,
          ctx,
          {
            maxTransitions: engineMaxTransitions(),
            maxExecutions: MAX_DRAIN_STEPS - intakeExecutions,
          },
        );
        chargedExecutions = engineOutcome.executions + intakeExecutions;
        committing = true;
        await commitFold(params.artifactsDir, engineOutcome.state, ctx.tx, assertOwnership);
        return engineOutcome;
      } catch (error) {
        // A commit I/O failure leaves an exact replay receipt, not a new failure-state commit.
        if (committing) throw error;
        // A suspended fold may have lost its lease. Do not let the throw-path
        // commit overwrite a successor or consume staging it no longer owns.
        // Leave staging for the next holder's ordinary recovery + bundle reload.
        try {
          await assertOwnership();
        } catch (ownershipError) {
          if (ownershipError instanceof Error && ownershipError !== error) {
            ownershipError.cause = error;
          }
          throw ownershipError;
        }
        // Commit-on-throw: persist the carried bundle WITH dispatch-local
        // failure attribution, then rethrow. This replaces the old catch's
        // second lock acquisition (a deterministic timeout under one hold).
        const bundle = ctx.currentBundleRef.value;
        const failure =
          ctx.failureRef.value ??
          (() => {
            const found = findExecutorFailure(error);
            return found
              ? { executor: found.executor, obligation: found.obligation }
              : null;
          })();
        const failedState = deriveAuditState(bundle, { emitStaleness: false });
        failedState.last_executor = failure?.executor ?? undefined;
        failedState.last_obligation = failure?.obligation ?? undefined;
        try {
          await commitFold(
            params.artifactsDir,
            { ...bundle, audit_state: failedState },
            ctx.tx,
            assertOwnership,
          );
        } catch (commitError) {
          throw new AggregateError(
            [error, commitError],
            errorMessage(error) + "; also failed to persist the audit fold: " + errorMessage(commitError),
            { cause: error },
          );
        }
        throw error;
      } finally {
        foldLogger.event({
          kind: "outcome",
          note: "fold_hold",
          duration_ms: Date.now() - holdStartMs,
          ...(chargedExecutions === undefined
            ? {}
            : { executions: chargedExecutions }),
        });
      }
    },
  );

  // The ONE consolidated staleness record for the whole fold (preserve list):
  // every in-fold derivation ran emit-off, so this is the only scan-level
  // record this call emits (forced applies keep their own per-apply records,
  // exactly as each per-transition runAuditStep call did before the collapse).
  const finalStale = computeStaleArtifacts(outcome.state, { emit: false });
  emitStalenessRecord(
    finalStale,
    isMetadataMigrationStaleness(outcome.state)
      ? "metadata_schema_version_migration"
      : undefined,
    outcome.state,
  );

  // THE emission boundary — the one place every emitted step kind passes
  // through. Draining the carry here, rather than at the semantic-review
  // obligation that produces most of it, is what makes "stated on exactly one
  // emitted step, WHICHEVER step that is" true for every kind. A terminal
  // intent is deliberately excluded: it is not a step, and the terminal
  // conversion below promotes — the carry has nowhere left to be stated, and
  // the run is over.
  if (outcome.step && outcome.step.kind !== "terminal_intent") {
    return outcome.step;
  }

  if (outcome.step) {
    // Guard terminals convert POST-commit, POST-hold: buildTerminalStep can
    // promote, which writes outside the dir and removes a complete run's snapshot.
    return await buildTerminalStep(
      params,
      outcome.step.bundle,
      outcome.step.state,
      outcome.step.reason,
    );
  }

  if (outcome.stopped === "budget") {
    // The pacing cap (MAX_DRAIN_STEPS charged executions), spent gracefully:
    // the run is paused resumably — the committed state resumes on the next
    // call. Never non-convergence; never routed through the stalled branch.
    const bundle = outcome.state;
    const state =
      bundle.audit_state ?? deriveAuditState(bundle, { emitStaleness: false });
    const reason =
      `Pacing cap: this call spent its ${MAX_DRAIN_STEPS}-execution budget and paused. ` +
      "Nothing is wrong — the fold's work is committed; re-run next-step to resume.";
    return resumeStep(params, bundle, state, reason);
  }

  // The engine stamps the limit that fired on the result (`stoppedBound`), so
  // `describeStoppedFold` reports the number in force with nothing restated
  // here. Budget stops were handled above; what reaches this branch is genuine
  // non-convergence (the derived transition backstop, which the execution
  // budget makes unreachable in practice — a backstop firing IS the anomaly).
  const stalled = describeStoppedFold(outcome);
  if (stalled) {
    const bundle = await withArtifactTreeHold(params.artifactsDir, undefined, () => loadArtifactBundle(params.artifactsDir, {}));
    const decision = decideNextStep(bundle);
    const reason = `The deterministic fold ${stalled.cause} — an obligation is re-selecting without clearing its own ` +
      `actionable state (${stalled.spinning}). ` +
      "The run is paused. Inspect its current question workload and recorded errors, then re-run next-step.";
    await writeHandoffOnly({
      root: params.root, artifactsDir: params.artifactsDir, bundle, audit_state: decision.state,
      progress_summary: reason,
      stop: { kind: "blocked", command: nextStepCommand(params.root, params.artifactsDir) },
    });
    return { kind: "blocked", state: decision.state, bundle, reason };
  }

  // No actionable obligation: the fold reached completion (e.g. synthesis flipped
  // the state to complete and every obligation is now satisfied). Build the
  // terminal: `complete` when the state is complete / a report is rendered,
  // else blocked. A complete state's summary is the decision's own reason.
  const bundle = await withArtifactTreeHold(params.artifactsDir, undefined, () => loadArtifactBundle(params.artifactsDir, {}));
  const decision = decideNextStep(bundle);
  const state = decision.state;
  return buildTerminalStep(
    params,
    bundle,
    state,
    state.status === "complete"
      ? decision.reason
      : ctx.lastSummaryRef.value || decision.reason,
  );
}
