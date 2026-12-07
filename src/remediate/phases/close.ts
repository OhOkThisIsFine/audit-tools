import { readGitPathList } from "audit-tools/shared";
import { workingTreeTree } from "../../shared/git.js";
import { admitRemediationDirtyBaseline } from "../state/dirtyBaseline.js";
import { assertApprovedRuntimePlan, RemediationPlanAuthorityError } from "../contractPipeline/runtimePlanAuthority.js";
import { executionPlanContextIssues } from "../contractPipeline/executionPlan.js";
import { contentSha256 } from "../../shared/submission/hostHandoffCore.js";
import { AcceptedConformanceReviewSchema, ContractReviewOutcomeSchema, type ContractReviewOutcome } from "../../shared/types/reviewIndependence.js";
import { archiveConformanceSubjects, assertSuccessfulConformance } from "./triageConformance.js";
import { readContractReviewOutcomes } from "./closeReviewProvenance.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
import { StateStore, type RemediationState } from "../state/store.js";
import { presentReportStep } from "../steps/frictionCloseout.js";
import { FRICTION_CAPTURE_DIRNAME } from "../../shared/io/frictionCapture.js";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { OrchestratorOptions } from "../types/options.js";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import {
  AGENT_FEEDBACK_FILENAME,
  normalizeRepoPath,
  parseReflectionsNdjson,
  readOptionalJsonFile,
  readOptionalTextFile,
  renderProcessFeedbackSection,
  reportDiscardedReflections,
  stagedAndUntracked,
  stableStringify,
  writeJsonFile,
  writeTextFile,
  RemediationOutcomeStatusSchema,
  REMEDIATION_OUTCOMES_CONTRACT_VERSION,
  countBy,
  commandLeavesDeclaredShape,
  parseCommandString,
  runTrackedAsync,
  compareCodeUnits,
  runAdmittedProjectTestCommand,
  runAdmittedProjectE2eCommand,
  readSubmissionLedger,
  assertValidRemediationOutcomesReport,
  archiveFrictionRecords,
  normalizeRepoRelPath,
  outputDirFor,
  toPosixPath,
  uniqueSorted,
  REMEDIATION_OUTCOMES_FILENAME,
  REMEDIATION_REPORT_FILENAME,
} from "audit-tools/shared";
import { errorMessage } from "../../shared/io/json.js";
import type {
  AgentReflection,
  RemediationOutcome,
  RemediationOutcomeStatus,
  RemediationOutcomesReport,
  RunLogger,
  VerificationReport,
  FindingVerificationTrace,
  VerificationTraceEntry,
} from "audit-tools/shared";
import { CONTRACT_PIPELINE_VERIFICATION_REPORT_VERSION } from "audit-tools/shared";
import { FAILURE_OUTPUT_TAIL_CHARS } from "./constants.js";
import { verifyAnalyzerLeads } from "./closeVerifyAnalyzerLeads.js";
import {
  admittedFailureOutput,
  verifyLandingGates,
  type LandingGateVerifyOutcome,
} from "./closeVerifyLandingGates.js";
import {
  bindSourceVerification,
  verifyHeadEvidenceAgainstFindings,
  type HeadEvidenceOutcome,
} from "./closeVerifyHeadEvidence.js";
import type { ClosingAction } from "audit-tools/shared";
import type {
  ClosingActionPreview,
  ClosingDeliveryTarget,
  CoverageLedgerEntry,
  Finding,
  NeverPlannedDropReason,
  OutcomeCoverageEntry,
  OutcomeCoverageLedger,
  RemediationItemState,
  RemediationOutcomeFinalStatus,
  RemediationOutcomeItem,
} from "../state/types.js";
import { intakePaths, readSourceManifest, type IntakeSourceManifest } from "../intake.js";
import { isAuditFindingsReport } from "./plan.js";
import {
  dispositionToOutcomeStatus,
  isSkipStatus,
  isTerminalStatus,
  isUnsuccessfulEndStatus,
  isVerifiedCompleteStatus,
  requiresVerificationEvidence,
  resolveDisposition,
} from "../state/itemStatus.js";
// Brand-new exports of `src/shared/types/remediationOutcome.ts` (CDC-25/
// CDC-28), not yet re-exported through the `audit-tools/shared` barrel
// (outside this module's file_scope and this work item's allowed_files) — see
// the identical note in `src/remediate/state/types.ts`.
import {
  ABSENT_FINAL_GATE_REPORT,
  FinalGateReportSchema,
  NO_RECOVERY,
  carriesGateVerdict,
  isCompleteEvidence,
  mechanismContradictsOutcome,
  missingEvidenceParts,
  type Evidence,
  type FinalGateReport,
  type RecoveryMark,
  type RunRecovery,
} from "../../shared/types/remediationOutcome.js";
// The gate record's PATH is single-sourced by the module that writes it. Leaf
// import (finalGate.ts imports only gateCommands.ts + shared), so this adds no
// cycle — and the alternative, a second `"final-gate-outcome.json"` literal
// here, is exactly the drift the layout registry exists to prevent.
import { finalGateOutcomePath } from "../steps/finalGate.js";
import { runCloseAcceptance, type CombinedTestResult } from "./closeAcceptance.js";

const LANDING_GATE_EFFECT = "Landing checks do not withhold the closing action; a failure keeps the run artifacts for diagnosis.";

// Derived from the single source so the key list can never drift from the
// RemediationOutcomeStatus contract (A6).

const OUTCOME_KEYS: RemediationOutcomeStatus[] = [
  ...RemediationOutcomeStatusSchema.options,
];

/** Source and request outcomes that leave the run unfinished. */
const UNFINISHED_OUTCOMES: ReadonlySet<string> = new Set(["blocked", "pending", "deferred"]);

/** An item status that needs no more work: verified complete, or skipped. */
function isSettledStatus(status: string): boolean {
  return isVerifiedCompleteStatus(status) || isSkipStatus(status);
}

/**
 * Retry-oriented final status per outcome (see RemediationOutcomeFinalStatus).
 * `verified_already_fixed` (CDC-25) joins `resolved`/`verified_no_change`
 * under `fixed` — the code was already correct at HEAD, requiring no diff, the
 * same shape as a no-change fix. `refuted` joins `inappropriate` under
 * `skipped` — investigation determined the finding is not a real problem, so
 * like a deemed-inappropriate finding it needs no retry; the substantive "why"
 * for both new members lives in the outcome's `evidence` triple, not in this
 * coarse four-value retry bucket.
 */
const FINAL_STATUS_BY_OUTCOME: Record<
  RemediationOutcomeStatus,
  RemediationOutcomeFinalStatus
> = {
  resolved: "fixed",
  verified_no_change: "fixed",
  inappropriate: "skipped",
  ignored: "ignored",
  blocked: "failed",
  pending: "pending",
  deferred: "deferred",
  verified_already_fixed: "fixed",
  refuted: "skipped",
};

// Skipped and ignored outcomes must always carry a non-empty reason in the
// outcomes contract; these defaults cover items whose state lost the rationale.
const DEFAULT_REASON_BY_OUTCOME: Partial<
  Record<RemediationOutcomeStatus, string>
> = {
  inappropriate: "Deemed inappropriate during remediation.",
  ignored: "Ignored by user.",
};

/**
 * How this run was recovered, as read from the submission ledger at close.
 *
 * THE LEDGER'S READER. Every append site writes the ledger; until this existed,
 * no CLOSE-phase surface read it, so a run repaired through a recovery verb — a
 * lower evidence bar than the normal lane's — produced a completion report
 * byte-identical to a clean one. The facts were durable and unreadable at the
 * same time.
 *
 * Read once and shared by the outcomes contract and Markdown so they cite
 * the same recovery facts. The submission ledger remains with the run.
 */
export async function readRunRecoveryFacts(
  artifactsDir: string,
  state: RemediationState | null,
): Promise<RunRecovery> {
  const runId = state?.plan?.plan_id;
  let ledger;
  try {
    ledger = await readSubmissionLedger(artifactsDir);
  } catch (error) {
    return { ...NO_RECOVERY, read_error: errorMessage(error) };
  }
  if (ledger.read_error !== undefined) return { ...NO_RECOVERY, read_error: ledger.read_error };
  const marksFor = (kind: RecoveryMark["kind"]): RecoveryMark[] =>
    ledger
      .filter(
        (event) => event.kind === kind && (runId === undefined || event.run_id === runId),
      )
      .map((event) => ({
        kind,
        submission_id: event.submission_id,
        lane: event.lane,
        ...(event.issue_code ? { issue_code: event.issue_code } : {}),
        recorded_at: event.recorded_at,
      }));
  return {
    // Arrival order is the ledger's own and the filters above preserve it.
    recovered_by_hand: marksFor("recovered_by_hand"),
    accepted_via_recovery: marksFor("accepted_via_recovery"),
    // A per-read count: `dropped` names lines this read could not parse, and no
    // run scoping applies to it. Carried so a surface cannot report a run
    // cleaner than the ledger actually was.
    dropped_lines: ledger.dropped.length,
  };
}

/** The reason a closing action of `none` committed nothing, or that an action failed; otherwise undefined. */
function closingStatusReason(closingResult: ClosingResult): string | undefined {
  if (closingResult.status === "skipped" && closingResult.action === "none") {
    return "closing action is 'none' — no commit/push/publish configured";
  }
  if (closingResult.status === "unresolved") {
    return "the operator closed reporting without a tool-verified action outcome";
  }
  if (closingResult.status === "failed") {
    return closingResult.nondelivery_reason ?? `closing action '${closingResult.action}' failed`;
  }
  return undefined;
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function durationBetweenMs(
  startedAt: string | undefined,
  completedAt: string | undefined,
): number | undefined {
  const started = parseTimestamp(startedAt);
  const completed = parseTimestamp(completedAt);
  if (started === undefined || completed === undefined || completed < started) {
    return undefined;
  }
  return completed - started;
}

/**
 * Read the run's tool-owned gate outcome for the report.
 *
 * The gate WRITES `final-gate-outcome.json` on every evaluation; until this
 * reader existed, nothing consumed it — so a scoped-out or suppressed run
 * produced a completion report byte-identical to one written after a green
 * floor, which is the whole defect the record was added to close. A record that
 * is missing, unreadable, or fails its schema degrades to
 * {@link ABSENT_FINAL_GATE_REPORT}: stated as absent, never as green.
 */
export async function readFinalGateReport(
  artifactsDir: string,
): Promise<FinalGateReport> {
  const raw = await readOptionalJsonFile<unknown>(
    finalGateOutcomePath(artifactsDir),
  ).catch(() => undefined);
  if (raw === undefined || raw === null || typeof raw !== "object") {
    return ABSENT_FINAL_GATE_REPORT;
  }
  // The on-disk record carries its own `schema_version`; the REPORT field does
  // not (the outcomes contract has one of its own). Drop that key and keep the
  // schema `.strict()` for everything else, so an unknown field is still a
  // refusal rather than something that rides silently into the contract.
  const { schema_version: _recordVersion, ...body } = raw as Record<string, unknown>;
  const parsed = FinalGateReportSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ...ABSENT_FINAL_GATE_REPORT,
      reason:
        "a gate outcome record exists but does not match the outcome contract; " +
        "treated as no verdict",
    };
  }
  // Defense in depth against a hand-edited or older record: only a
  // verdict-bearing kind may carry a verdict — `executed` because a judge just
  // ran, `history` because one ruled on this exact tree content and the answer
  // cannot have changed. A not-run kind asserting `passed: true` is normalized
  // away here rather than reprinted into the report.
  return carriesGateVerdict(parsed.data.outcome)
    ? parsed.data
    : { ...parsed.data, passed: null, commands_run: 0 };
}

/**
 * Surface the read-at-HEAD evidence leg's verdicts. Recorded, never silent:
 * an item the leg DECLINED to determine is exactly the case a reader must be
 * able to tell apart from one it determined, so the reason is stated even
 * though the item's outcome is unchanged.
 *
 * The WITHHELD reason is the whole point of this function on a real run. The
 * leg's rule needs the two reads (the audit's commit `B` and HEAD), and no
 * audit artifact records `B` — so every candidate is withheld with that reason,
 * and an operator reading only stderr must not be left guessing whether the leg
 * ran and found nothing or never ran at all.
 */
function reportHeadEvidence(
  outcome: HeadEvidenceOutcome,
  runLogger: RunLogger | undefined,
): void {
  if (!outcome.ran) return;
  for (const record of outcome.withheld) {
    console.warn(`[head-evidence] ${record.finding_id}: ${record.reason}`);
  }
  runLogger?.event({
    phase: "close",
    kind: "state",
    obligation: "closing",
    note: `Read-at-HEAD checked ${outcome.withheld.length} citation(s) against audit commit ` +
      `${outcome.base ?? "(none recorded)"} and HEAD ${outcome.head}. No behavioral verdict was inferred.`,
  });
}

/**
 * Phase 7B — capture one outcome per finding (lens, affected file types, how it
 * landed, rework count, closing status). Surface only: the auditor does not
 * consume this automatically.
 */
export function buildRemediationOutcomesReport(
  state: RemediationState,
  closingResult: ClosingResult,
  // Defaults to ABSENT so every existing caller keeps compiling AND keeps
  // telling the truth: a caller that supplies no gate outcome is a run with no
  // gate outcome, which the contract now states outright.
  finalGate: FinalGateReport = ABSENT_FINAL_GATE_REPORT,
  // Same discipline one field over: a caller that supplies no recovery facts is
  // a caller that read no ledger, and the honest statement for that is the
  // empty set — never an omitted key, which a reader could not tell from a
  // release that did not record recovery at all.
  recovery: RunRecovery = NO_RECOVERY,
  contractReviews: readonly ContractReviewOutcome[] = [],
): RemediationOutcomesReport {
  const outcomes: RemediationOutcome[] = [];
  const closeReason = closingStatusReason(closingResult);
  const planUnits = state.plan?.units ?? [];
  const unitsByFinding = new Map<string, (typeof planUnits)[number][]>();
  const executionOutcomes = planUnits.map(unit => {
    // Each unit contributes at most once per source, in original plan order.
    for (const findingId of new Set(unit.source_finding_ids)) {
      const units = unitsByFinding.get(findingId);
      if (units) units.push(unit);
      else unitsByFinding.set(findingId, [unit]);
    }
    const item = state.items?.[unit.id];
    return {
      unit_id: unit.id, title: unit.title, source_finding_ids: [...unit.source_finding_ids],
      status: item?.status ?? "pending",
      required_tests: [...unit.required_tests], evidence: [...(item?.host_result_evidence ?? [])],
      rework_count: item?.rework_count ?? 0,
      ...(item?.host_landed_commit ? {landed_commit:item.host_landed_commit} : {}),
      ...(item?.host_landed_files ? {landed_files:[...item.host_landed_files]} : {}),
      ...(item?.failure_reason ? { reason: item.failure_reason } : !item ? {reason:"No execution state was recorded for this reviewed unit."} : !isSettledStatus(item.status) ? {reason:`Execution unit remains ${item.status}.`} : {}),
      ...(item?.conformance_review ? { conformance_review: AcceptedConformanceReviewSchema.parse(item.conformance_review) } : {}),
      ...(item?.started_at ? { started_at: item.started_at } : {}),
      ...(item?.completed_at ? { completed_at: item.completed_at } : {}),
    };
  });
  let requestOutcome: RemediationOutcomesReport["request_outcome"];
  const requestDisposition = state.plan?.request_disposition;
  if (state.plan?.request || requestDisposition) {
    const units = state.plan?.units ?? [];
    const items = units.map(unit => state.items?.[unit.id]);
    const settled = items.length > 0 && items.every(item => item && isSettledStatus(item.status));
    const skipped = items.filter(item => item && isSkipStatus(item.status));
    const status = requestDisposition?.status ??
      (items.some(item => !item || isUnsuccessfulEndStatus(item.status)) ? "blocked" :
       settled && skipped.length > 0 ? "ignored" : settled ? "resolved" : "pending");
    requestOutcome = {
      status,
      reason:requestDisposition?.reason ?? (status === "ignored"
        ? skipped.map(item => item!.failure_reason ?? "Owner declined this execution unit").join("; ")
        : status === "resolved" ? "All reviewed execution units were verified."
        : "The request still has unfinished execution work."),
      evidence:requestDisposition?.evidence ?? executionOutcomes.flatMap(unit => unit.evidence),
      unit_ids:units.map(unit => unit.id),
    };
  }
  const sourceFindings = new Map((state.plan?.findings ?? []).map(finding => [finding.id, finding]));
  const coverageEntries = state.plan_coverage?.entries ?? [];
  const coverageByFinding = new Map<string, (typeof coverageEntries)[number]>();
  for (const entry of coverageEntries) {
    if (!coverageByFinding.has(entry.finding_id)) coverageByFinding.set(entry.finding_id, entry);
    const original = sourceFindings.get(entry.finding_id);
    if (entry.finding && original && contentSha256(entry.finding) !== contentSha256(original)) {
      throw new Error(`Conflicting original source payload for ${entry.finding_id}; refusing an ambiguous outcome.`);
    }
    if (entry.finding && !original) sourceFindings.set(entry.finding_id, entry.finding);
  }
  const sourceDispositions = state.plan?.source_dispositions ?? [];
  const dispositionByFinding = new Map<string, (typeof sourceDispositions)[number]>();
  for (const entry of sourceDispositions) {
    if (!dispositionByFinding.has(entry.finding_id)) dispositionByFinding.set(entry.finding_id, entry);
  }
  for (const finding of sourceFindings.values()) {
    const units = unitsByFinding.get(finding.id) ?? [];
    const linked = units.map(unit => state.items?.[unit.id]);
    const coverage = coverageByFinding.get(finding.id);
    const coverageDrop = coverage && DROP_REASON_BY_DISPOSITION[coverage.disposition];
    const settledWithOwnerSkip = linked.length > 0 && linked.every(item => item && isSettledStatus(item.status)) && linked.some(item => item && isSkipStatus(item.status));
    const unitOwnerDisposition = settledWithOwnerSkip ? {
      status:linked.every(item => item?.status === "deemed_inappropriate") ? "declined" as const : "ignored" as const,
      reason:linked.filter(item => item && isSkipStatus(item.status)).map(item => item!.failure_reason ?? "Owner declined this execution unit").join("; "),
    } : undefined;
    const ownerDisposition = state.finding_dispositions?.[finding.id] ?? unitOwnerDisposition ??
      (coverageDrop ? {status:"ignored" as const, reason:coverage.rationale ?? `Source was not scheduled: ${coverageDrop}`} : undefined);
    const semanticDisposition = dispositionByFinding.get(finding.id);
    const recorded = state.source_verifications?.[finding.id];
    const verified = recorded?.review_revision_sha256 === state.plan?.review_revision_sha256 &&
      recorded?.source_sha256 === contentSha256(finding) ? recorded : undefined;
    const allVerified = linked.length > 0 && linked.every(item => item && isVerifiedCompleteStatus(item.status));
    // A no-change assertion alone does not settle a relocated defect. A
    // current independent review of the actual verification (whose receipt
    // runClosePhase checked) can close the linked execution unit as usual.
    const behaviorRecheck = verified?.behavior_recheck_reason &&
      !(allVerified && state.conformance_review?.enabled &&
        linked.every(item => item?.conformance_review?.review.mode === "independent"))
      ? verified.behavior_recheck_reason : undefined;
    const starts = linked.flatMap(item => item?.started_at ? [item.started_at] : []).sort();
    const ends = linked.flatMap(item => item?.completed_at ? [item.completed_at] : []).sort();
    const hasBlocked = linked.some(item => !item || isUnsuccessfulEndStatus(item.status));
    const sourceDeferred = semanticDisposition?.status === "deferred";
    const sourcePending = !ownerDisposition && !semanticDisposition && units.length > 0 && !hasBlocked && !sourceDeferred && !allVerified;
    const sharedStatus = linked.length > 0 && linked.every(item => item?.status === linked[0]?.status) ? linked[0]?.status : undefined;
    const status: RemediationItemState["status"] = ownerDisposition ? ownerDisposition.status === "declined" ? "deemed_inappropriate" : "ignored"
      : semanticDisposition?.status === "deferred" ? "blocked"
      : semanticDisposition ? "resolved_no_change"
      : allVerified ? linked.every(item => item?.status === "resolved_no_change") ? "resolved_no_change" : "resolved"
      : sourcePending ? sharedStatus ?? "pending" : sharedStatus && isUnsuccessfulEndStatus(sharedStatus) ? sharedStatus : "blocked";
    // A source aggregation is not an execution item. Evidence remains keyed by
    // original source identity, so shared units cannot overwrite another source.
    const item = {
      status,
      ...verified,
      disposition_override: ownerDisposition ? undefined : semanticDisposition?.status === "already_fixed" ? "verified_already_fixed" as const
        : semanticDisposition?.status === "refuted" ? "refuted" as const : verified?.disposition_override,
      failure_reason: ownerDisposition?.reason ?? semanticDisposition?.reason ??
        (!allVerified ? units.length === 0 ? "No reviewed execution unit or source disposition covers this finding."
          : "Not every required execution unit was verified: " + units.map((unit, i) => `${unit.id}=${linked[i]?.status ?? "missing"}${linked[i]?.failure_reason ? ` (${linked[i]!.failure_reason})` : ""}`).join(", ") : undefined),
      rework_count: linked.reduce((sum, item) => sum + (item?.rework_count ?? 0), 0),
      started_at: starts[0], completed_at: linked.length > 0 && ends.length === linked.length ? ends.at(-1) : undefined,
    };
    // Source verdicts retain pending/deferred separately from blocked. A
    // successful source requires every linked unit verified, or an independently
    // corroborated explicit source disposition; an empty link set never passes.
    let outcome: RemediationOutcomeStatus;
    let originalState: RemediationItemState["status"] | undefined;
    let evidence: Evidence | undefined;
    let recordedByModule: string | undefined;
    let evidenceRefusalReason: string | undefined;
    if (behaviorRecheck && !ownerDisposition && !sourceDeferred) {
      outcome = "blocked";
      evidenceRefusalReason = behaviorRecheck;
    } else if (sourceDeferred && !ownerDisposition) {
      outcome = "deferred";
    } else if (sourcePending) {
      outcome = "pending";
      originalState = sharedStatus;
    } else if (!isTerminalStatus(item.status)) {
      outcome = "blocked";
      originalState = sharedStatus;
    } else {
      const disposition = resolveDisposition(item.status, item.disposition_override);
      if (requiresVerificationEvidence(disposition)) {
        // INV-ISC-EVIDENCE-EMITTED — the writer-side backstop. REFUSE a
        // `verified_already_fixed`/`refuted` terminal disposition whose
        // evidence triple is incomplete, or whose complete triple's mechanism
        // CONTRADICTS the disposition it is meant to establish (RED
        // condition (4)'s mechanism-contradiction leg, the W4 witness) —
        // record a non-terminal `blocked` outcome naming the missing or
        // contradicting part instead of a green close on the audit's
        // assertion alone.
        const missing = missingEvidenceParts(item.evidence);
        if (missing.length > 0 || !isCompleteEvidence(item.evidence)) {
          outcome = "blocked";
          evidenceRefusalReason = `incomplete verification evidence for disposition '${disposition}' (missing: ${missing.join(", ")})`;
        } else {
          const candidateOutcome = dispositionToOutcomeStatus(disposition);
          if (mechanismContradictsOutcome(candidateOutcome, item.evidence.mechanism)) {
            outcome = "blocked";
            evidenceRefusalReason = `evidence mechanism '${item.evidence.mechanism}' contradicts disposition '${disposition}'`;
          } else {
            outcome = candidateOutcome;
            evidence = item.evidence;
            recordedByModule = item.recorded_by_module;
          }
        }
      } else {
        outcome = dispositionToOutcomeStatus(disposition);
        // Evidence is optional decoration for the original five dispositions,
        // but when a module DID record it, round-trip it byte-exact (the
        // ATTRIBUTION ROUND-TRIP) rather than silently dropping it.
        if (isCompleteEvidence(item.evidence)) {
          evidence = item.evidence;
          recordedByModule = item.recorded_by_module;
        }
      }
    }
    const fileExts = uniqueSorted(
      (finding?.affected_files ?? [])
        .map((file) => extname(file.path).toLowerCase())
        .filter((ext) => ext.length > 0),
    );
    const durationMs = durationBetweenMs(item.started_at, item.completed_at);
    const isSuccessfulOutcome =
      outcome === "resolved" ||
      outcome === "verified_no_change" ||
      outcome === "verified_already_fixed" ||
      outcome === "refuted";
    let reason = !isSuccessfulOutcome ? item.failure_reason : undefined;
    if (evidenceRefusalReason) {
      reason = `INV-ISC-EVIDENCE-EMITTED refusal: ${evidenceRefusalReason}.${
        item.failure_reason ? ` ${item.failure_reason}` : ""
      }`;
    } else if (originalState) {
      reason = `Force-closed while non-terminal (original state '${originalState}').${
        item.failure_reason ? ` ${item.failure_reason}` : ""
      }`;
    } else if (!isSuccessfulOutcome && !reason) {
      reason = DEFAULT_REASON_BY_OUTCOME[outcome];
    }
    const base: RemediationOutcome = {
      finding_id: finding.id,
      lens: finding?.lens ?? "unknown",
      file_exts: fileExts,
      outcome,
      rework_count: item.rework_count ?? 0,
      closing_status: closingResult.status,
      ...(closeReason ? { closing_status_reason: closeReason } : {}),
      ...(reason ? { reason } : {}),
      ...(item.started_at ? { started_at: item.started_at } : {}),
      ...(item.completed_at ? { completed_at: item.completed_at } : {}),
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      ...(item.mechanical_verification
        ? { mechanical_verification: item.mechanical_verification }
        : {}),
      ...(item.mechanical_obligation_verifications
        ? { mechanical_obligation_verifications: item.mechanical_obligation_verifications }
        : {}),
      ...(evidence ? { evidence } : {}),
      ...(recordedByModule ? { recorded_by_module: recordedByModule } : {}),
    };
    const enriched: RemediationOutcomeItem = {
      ...base,
      finding,
      unit_ids: units.map(unit => unit.id),
      unit_dependencies: [...new Set(units.flatMap(unit => unit.dependencies))],
      unit_statuses: Object.fromEntries(units.map((unit,i) => [unit.id,linked[i]?.status ?? "missing"])),
      final_status: FINAL_STATUS_BY_OUTCOME[outcome],
      original_state: originalState,
    };
    outcomes.push(enriched);
  }
  outcomes.sort((a, b) => compareCodeUnits(a.finding_id, b.finding_id));

  // Zero-filled so every outcome status appears even when unused (byOutcome),
  // countBy(...) supplies the actual counts on top. Spreading the zero-filled
  // base first, then counts, preserves OUTCOME_KEYS insertion order — spread
  // only overwrites an existing key's value, never reorders or appends
  // (outcome is a closed enum, so counts can't introduce an unseen key).
  const byOutcome = {
    ...(Object.fromEntries(OUTCOME_KEYS.map((key) => [key, 0])) as Record<
      RemediationOutcomeStatus,
      number
    >),
    ...countBy(outcomes, (entry) => entry.outcome),
  } as Record<RemediationOutcomeStatus, number>;

  // Group outcomes by lens (preserving first-appearance order), then countBy
  // outcome status within each group — same per-lens/per-status counts and
  // insertion order as the original single-pass nested reduce, since
  // `by_lens` is only ever consumed key-sorted downstream (renderOutcomesSummary).
  const lensGroups = new Map<string, typeof outcomes>();
  for (const entry of outcomes) {
    const group = lensGroups.get(entry.lens);
    if (group) {
      group.push(entry);
    } else {
      lensGroups.set(entry.lens, [entry]);
    }
  }
  const byLens: Record<
    string,
    Partial<Record<RemediationOutcomeStatus, number>>
  > = {};
  for (const [lens, group] of lensGroups) {
    byLens[lens] = countBy(group, (entry) => entry.outcome) as Partial<
      Record<RemediationOutcomeStatus, number>
    >;
  }

  const startedEntries = outcomes
    .map((outcome) => ({
      value: outcome.started_at,
      timestamp: parseTimestamp(outcome.started_at),
    }))
    .filter(
      (entry): entry is { value: string; timestamp: number } =>
        entry.value !== undefined && entry.timestamp !== undefined,
    );
  const completedEntries = outcomes
    .map((outcome) => ({
      value: outcome.completed_at,
      timestamp: parseTimestamp(outcome.completed_at),
    }))
    .filter(
      (entry): entry is { value: string; timestamp: number } =>
        entry.value !== undefined && entry.timestamp !== undefined,
    );
  const aggregateStarted = startedEntries.reduce<
    { value: string; timestamp: number } | undefined
  >(
    (earliest, entry) =>
      !earliest || entry.timestamp < earliest.timestamp ? entry : earliest,
    undefined,
  );
  const aggregateCompleted = completedEntries.reduce<
    { value: string; timestamp: number } | undefined
  >(
    (latest, entry) =>
      !latest || entry.timestamp > latest.timestamp ? entry : latest,
    undefined,
  );
  const aggregateDuration =
    aggregateStarted && aggregateCompleted
      ? durationBetweenMs(aggregateStarted.value, aggregateCompleted.value)
      : undefined;

  return {
    contract_version: REMEDIATION_OUTCOMES_CONTRACT_VERSION,
    total: outcomes.length,
    by_outcome: byOutcome,
    by_lens: byLens,
    ...(aggregateStarted ? { started_at: aggregateStarted.value } : {}),
    ...(aggregateCompleted ? { completed_at: aggregateCompleted.value } : {}),
    ...(aggregateDuration !== undefined ? { duration_ms: aggregateDuration } : {}),
    final_gate: finalGate,
    recovery,
    ...(contractReviews.length > 0 ? { contract_reviews: contractReviews.map(review => ContractReviewOutcomeSchema.parse(review)) } : {}),
    outcomes,
    execution_outcomes: executionOutcomes,
    ...(requestDisposition ? {request_disposition:requestDisposition} : {}),
    ...(requestOutcome ? {request_outcome:requestOutcome} : {}),
    ...(state.plan ? {objective:state.plan.objective, ...(state.plan.request ? {request:state.plan.request} : {})} : {}),
  };
}

/** Drop-reason discriminator per never-planned coverage disposition. */
const DROP_REASON_BY_DISPOSITION: Partial<
  Record<CoverageLedgerEntry["disposition"], NeverPlannedDropReason>
> = {
  folded_into: "cross_lens_dedup",
  dropped_by_checkpoint: "intent_checkpoint",
  dropped_no_evidence: "no_evidence",
  dropped_phantom_paths: "phantom_paths",
  declined_by_review: "review_gate",
};

/**
 * Best-effort recovery of full Finding payloads for never-planned findings:
 * re-read the run's structured-audit intake source(s) (recorded in
 * intake/source-manifest.json) and index their findings by id. Never-planned
 * findings were removed from the plan before state.json was written, so the
 * intake source is the remaining payload authority for them. Any failure
 * (missing manifest, moved input, free-form source) degrades to an empty map —
 * the coverage entry then keeps its id/title without a payload.
 */
async function loadStructuredSourceFindingsById(
  options: OrchestratorOptions,
): Promise<Map<string, Finding>> {
  const findingsById = new Map<string, Finding>();
  let manifest: IntakeSourceManifest | undefined;
  try {
    manifest = await readSourceManifest(intakePaths(options.artifactsDir).sourceManifest);
  } catch {
    return findingsById;
  }
  for (const source of manifest?.sources ?? []) {
    if (source.type !== "structured_audit") continue;
    const sourcePath = isAbsolute(source.path)
      ? source.path
      : join(options.root, source.path);
    try {
      const parsed: unknown = JSON.parse(readFileSync(sourcePath, "utf8"));
      if (!isAuditFindingsReport(parsed)) continue;
      for (const finding of parsed.findings) {
        if (finding && typeof finding.id === "string" && !findingsById.has(finding.id)) {
          findingsById.set(finding.id, finding);
        }
      }
    } catch {
      // Best-effort: an unreadable source just means no payload recovery.
    }
  }
  return findingsById;
}

/**
 * Build the outcomes file's coverage-ledger section: the plan's coverage ledger
 * with every never-planned entry (cross-lens-deduped, checkpoint-dropped,
 * no-evidence, phantom-paths) enriched with a `drop_reason` discriminator and
 * its full `Finding` payload. Payloads resolve from, in order: the ledger entry
 * itself (when the plan recorded one), the live plan findings, and the
 * structured-audit intake source. Must run BEFORE close deletes state.json /
 * the artifacts dir — they are the only payload sources.
 */
export async function buildOutcomeCoverageLedger(
  state: RemediationState,
  options: OrchestratorOptions,
): Promise<OutcomeCoverageLedger | undefined> {
  const ledger = state.plan_coverage;
  if (!ledger) return undefined;
  const plannedById = new Map(
    (state.plan?.findings ?? []).map((finding) => [finding.id, finding]),
  );
  const needsSourcePayloads = ledger.entries.some(
    (entry) =>
      DROP_REASON_BY_DISPOSITION[entry.disposition] !== undefined &&
      !entry.finding &&
      !plannedById.has(entry.finding_id),
  );
  const sourceById = needsSourcePayloads
    ? await loadStructuredSourceFindingsById(options)
    : new Map<string, Finding>();
  const entries: OutcomeCoverageEntry[] = ledger.entries.map((entry) => {
    const dropReason = DROP_REASON_BY_DISPOSITION[entry.disposition];
    if (!dropReason) return entry;
    const finding =
      entry.finding ??
      plannedById.get(entry.finding_id) ??
      sourceById.get(entry.finding_id);
    return {
      ...entry,
      ...(finding ? { finding } : {}),
      drop_reason: dropReason,
    };
  });
  return { ...ledger, entries };
}

export interface ClosingCommandResult {
  command: string[];
  exit_code: number | null;
  stdout?: string;
  stderr?: string;
}

export interface ClosingResult {
  contract_version: "remediate-code-closing-result/v1alpha1";
  action: ClosingAction;
  status: "success" | "failed" | "skipped" | "unresolved";
  commands: ClosingCommandResult[];
  delivery?: ClosingDeliveryTarget;
  nondelivery_reason?: string;
  reconciliation?: ClosingReconciliation;
  observed_git_ref?: { ref: string; object_id: string };
  /** See `ClosingActionPreviewSchema.leftover_files` — same untouched-dirt set, at execute time. */
  leftover_files?: string[];
}

/**
 * Whether a closing action genuinely COMPLETED (COR-fb656e3f): it succeeded, OR
 * it was a skipped no-op (`action === "none"` — nothing was configured to do).
 * A *skipped nonnone* close did NOT complete; treating that as green would
 * pass the verification report and delete the (gitignored,
 * unrecoverable) artifacts dir for a run that never landed. Single-sourced here
 * so the verification trace, the report-level verdict, and the fully-green
 * cleanup gate can never drift on the classification.
 */
export function closingActionCompleted(closingResult: ClosingResult): boolean {
  if (isDeliveryAction(closingResult.action)) {
    const { delivery, commands } = closingResult;
    if (closingResult.status !== "success" || !delivery || !Array.isArray(commands)) return false;
    const isPr = closingResult.action === "open-pr";
    const [push, head, pr, verifiedPr] = commands.slice(isPr ? -4 : -1);
    return validDeliveryTarget(delivery, isPr) &&
      hasPushReceipt(push, delivery) &&
      (!isPr || (hasHeadReceipt(head, delivery, delivery.candidate) &&
        hasVerifiedPrReceipt(pr, verifiedPr, delivery)));
  }
  return (
    closingResult.status === "success" ||
    (closingResult.status === "skipped" && closingResult.action === "none")
  );
}

function trimOutput(value: unknown): string | undefined {
  const text = Buffer.isBuffer(value) ? value.toString() : String(value ?? "");
  const trimmed = text.trim().slice(-FAILURE_OUTPUT_TAIL_CHARS);
  return trimmed.length > 0 ? trimmed : undefined;
}

function trackedExecutionDiagnostic(result: Awaited<ReturnType<typeof runTrackedAsync>>): string | undefined {
  return result.error?.message ?? (result.signal ? `Stopped by signal ${result.signal}.` : undefined);
}

function commandResult(
  command: string[],
  result: Awaited<ReturnType<typeof runTrackedAsync>>,
): ClosingCommandResult {
  const diagnostic = trackedExecutionDiagnostic(result);
  const exactConfig = command[0] === "git" &&
    (command[1] === "config" && command[2] === "--get-all" || command[1] === "remote" && command[2] === "get-url");
  return {
    command,
    // A root exit code alone is not a receipt of the destination when the
    // tracked invocation failed. Use the existing no-replay recovery path.
    exit_code: result.error || result.signal ? null : result.status,
    stdout: command[0] === "git" && command[2] === "cat-file"
      ? String(result.stdout ?? "").split("\n\n", 1)[0]
      : exactConfig ? String(result.stdout ?? "").replace(/\r?\n$/, "") : trimOutput(result.stdout),
    stderr: trimOutput([result.stderr, diagnostic].filter(Boolean).join("\n")),
  };
}

/**
 * Spawn ONE closing-action command.
 *
 * ASYNC, for the same reason {@link runCombinedTestSuite} is, and it is not an
 * ornament: every closing command runs inside `advanceUnderPhaseLock`, with the
 * phase lock HELD. That lock's soundness rests on a `setInterval` mtime
 * heartbeat — a lock whose mtime stops advancing for ~30s is classified stale
 * and STOLEN by a second acquirer. A synchronous child blocks the event loop for
 * the entire spawn, so the heartbeat cannot fire, and the closing commands are
 * exactly the long ones: `git push` over the network, `gh pr create`, `npm
 * publish`, and an operator-authored `custom_command` of arbitrary duration. Any
 * one of them could out-sit the stale threshold and have the run's own lock
 * taken out from under it mid-close. Awaiting {@link runTrackedAsync} keeps the
 * loop turning for the whole command, so the heartbeat keeps the lock live.
 */
/**
 * Deadline for one closing-phase child: a closing command (`git push`,
 * `npm publish`, an operator `custom_command`) or a declared full/e2e suite.
 * These legitimately run minutes, so the bound matches the final gate's
 * one-hour suite bound — a bound against a child that never exits, not a
 * budget. Async keeps the held phase lock's heartbeat beating throughout;
 * without a declared timeout `runTrackedAsync` arms NO timer at all (INV-SSF
 * residual), which is what let a hung closing child wedge the fold.
 */
const CLOSING_CHILD_DEADLINE_MS = 3_600_000;
const AUTO_REMEDIATION_TAG = "auto-remediation";
const AUTO_REMEDIATION_TAG_REF = `refs/tags/${AUTO_REMEDIATION_TAG}`;

async function runTrackedCommand(
  root: string,
  command: string,
  args: string[],
): Promise<ClosingCommandResult> {
  const result = await runTrackedAsync([command, ...args], {
    cwd: root,
    windowsHide: true,
    timeout: CLOSING_CHILD_DEADLINE_MS,
  });
  return commandResult([command, ...args], result);
}

export type ClosingCommandRunner = typeof runTrackedCommand;
type ClosingOwnership = {
  assertOwnership?: () => Promise<void>;
  publishReport?: (state: RemediationState, assertOwnership: () => Promise<void>) => Promise<unknown>;
};
type ClosingOptions = OrchestratorOptions & ClosingOwnership & { closingCommandRunner?: ClosingCommandRunner };
function closingRunner(options: ClosingOptions): ClosingCommandRunner {
  return options.closingCommandRunner ?? runTrackedCommand;
}

function isSuccess(result: ClosingCommandResult): boolean {
  return result.exit_code === 0;
}

// .env* is an absolute hard-exclude: never stageable under any circumstance
// (secrets safety net), regardless of manifest or deliverable membership.
const ENV_EXCLUDE_PATTERN = /^\.env($|\.)/;
// .audit-tools/ scratch (state.json, locks, per-run steps/results) is excluded
// UNLESS the exact path is one of this run's own tool
// deliverables (see `toolDeliverablePaths`) — those are eligible for staging
// like any other manifest file.
const AUDIT_TOOLS_EXCLUDE_PATTERN = /^\.audit-tools\//;

/**
 * The run's authoritative edit-surface manifest — the ONLY files
 * `collectStagingFiles` may stage (invariant: "remediation close must never
 * commit files the run didn't touch").
 *
 * `state.applied_edit_surface` is the ground truth: the union of files from each
 *    prompt-bound host result whose landed commit, ancestry, changed-file set,
 *    write scope, and required tests were mechanically corroborated by the
 *    provider-neutral host handoff ingestion boundary. Already-landed paths
 *    are attribution of committed bytes, never a grant to stage later dirt.
 *    The accepted per-item landing files fence those paths out below.
 *
 * RUN-START-DIRTY GUARD: a file that was ALREADY dirty when the run started
 * (`state.run_start_dirty`, captured at the extracted-plan join site before any
 * remediation edit exists) cannot be the run's edit, so it is excluded here —
 * otherwise closing could sweep pre-existing user WIP into a later commit. A landed commit proves
 * which paths the commit changed; it does not prove the tool owns any
 * still-dirty pre-run content at those paths. Excluding source (1) paths too
 * prevents a merge attestation from sweeping the user's earlier WIP into a
 * later closing commit.
 * Unmarked legacy `run_start_dirty` cannot authorize closing work.
 *
 * An empty surface is legitimate (e.g. a run that only produced
 * `resolved_no_change` / skipped items) and correctly yields an empty
 * manifest: nothing but tool deliverables gets staged.
 *
 * Membership semantics: entries are compared via the canonical
 * `normalizeRepoPath` key (forward-slash, `./`-stripped, lowercased — the
 * repo's single path normalizer), so a declared `./Src/Foo.ts` matches git's
 * `Src/Foo.ts`. The RETURNED strings keep their original casing; the
 * normalized form is only ever a comparison key (see `collectStagingFiles`).
 */
function resolveEditSurfaceManifest(state: RemediationState): string[] {
  const files = new Set<string>();
  const runStartDirtyKeys = new Set(
    admitRemediationDirtyBaseline(state).map(normalizeRepoPath),
  );
  // Accepted source changes already live in their corroborated commits. A
  // later dirty version, even one restoring the original reviewed bytes, is
  // not attributed by that commit. Preserve it as leftover rather than stage
  // it again. This uses actual landed files, never the unit's write grant:
  // other hand-applied paths retain the existing manifest behavior.
  const landedKeys = new Set(
    Object.values(state.items ?? {}).flatMap(item =>
      item.host_landed_commit ? (item.host_landed_files ?? []).map(normalizeRepoPath) : [],
    ),
  );
  const addUnlessPreexistingDirt = (path: string): void => {
    const key = normalizeRepoPath(path);
    if (!runStartDirtyKeys.has(key) && !landedKeys.has(key)) files.add(path);
  };
  for (const path of state.applied_edit_surface ?? []) {
    addUnlessPreexistingDirt(path);
  }
  return [...files];
}

/**
 * Repo-relative paths of the tool-emitted root deliverables `.gitignore`
 * re-includes for tracking (`!.audit-tools/remediation-report.md`,
 * `!.audit-tools/remediation-outcomes.json`) — the two files this close phase
 * itself writes (see the end of `runClosePhase`) that are meant to be
 * committed. Computed from `options` (never a hardcoded `.audit-tools/…`
 * literal) so a non-default `--artifacts-dir` resolves correctly.
 *
 * Deliberately excludes `verification_report.json` / `remediation-state.
 * complete.json`: `.gitignore` does NOT re-include those, so they are never
 * visible to `stagedAndUntracked` (which honours `--exclude-standard`) and
 * need no carve-out here.
 *
 * KNOWN ORDERING NOTE: `runClosePhase` calls `executeClosingAction` (which is
 * where `collectStagingFiles` actually runs) BEFORE it writes these two
 * deliverables to disk — their own content describes THIS closing action's
 * outcome (status/commands), so they cannot exist yet at commit time without
 * describing a commit that hasn't happened. Carving them out of the exclude
 * pattern here does not retroactively stage them into the SAME commit; it
 * means that if they are already dirty for any other reason when
 * `collectStagingFiles` runs (re-included per `.gitignore`, tracked from a
 * prior run, hand-edited, etc.), they are correctly treated as legitimate
 * tool output rather than swept out by the blanket `.audit-tools/` exclude.
 */
function toolDeliverablePaths(options: OrchestratorOptions): string[] {
  const outputDir = outputDirFor(options.artifactsDir);
  return [REMEDIATION_REPORT_FILENAME, REMEDIATION_OUTCOMES_FILENAME].map((name) =>
    toPosixPath(relative(options.root, join(outputDir, name))),
  );
}

/** `collectStagingFiles`'s manifest-scoped result. */
export interface StagingSelection {
  /** Manifest (or deliverable) files that are currently dirty — safe to stage. */
  files: string[];
  /**
   * Currently-dirty files that are NEITHER in `manifest` nor a deliverable —
   * pre-existing/unrelated dirt the run never touched. Never staged; surfaced
   * so the host/user can see what was deliberately left alone.
   */
  leftover: string[];
}

/**
 * INVARIANT (V2 fix): remediation close must never commit files the run
 * didn't touch. This is the single chokepoint both the preview
 * (`checkClosingPreview`) and the execute path (`executeClosingAction`) stage
 * through — never a repo-wide `git diff`/`ls-files` sweep.
 *
 * Formula: `files = manifest ∩ currently-dirty` (plus `deliverables`, which
 * are unioned into the effective manifest so they stage like any other
 * manifest entry — see `toolDeliverablePaths`). Any currently-dirty path
 * outside that set is `leftover`: reported, never staged, never committed —
 * committing LESS than a dirty tree is always safe, so a leftover never blocks
 * or aborts the close (a full-abort-on-unrelated-dirt policy would make the
 * tool unusable against a routinely-dirty working tree).
 *
 * TOCTOU note: this recomputes "currently-dirty" fresh on every call (by
 * design — a file the user touched between preview and execute must be
 * re-observed). What it can NEVER do is widen `files` beyond `manifest ∪
 * deliverables`: a newly-dirtied path outside the manifest can only ever land
 * in `leftover`, never `files`. `pre_authorized: true` (see
 * `checkClosingPreview`) only skips the interactive preview step; it does not
 * — and structurally cannot — enlarge what this function is willing to stage.
 *
 * `.env*` is excluded even from an explicit manifest entry (defense-in-depth
 * against ever committing a secret); `.audit-tools/` scratch is excluded
 * unless the path is exactly a caller-supplied deliverable.
 *
 * Path comparison is TWO-TIER: an exact case-preserving key first
 * (`repoPathExactKey` — forward-slash, `./`-stripped), then the canonical
 * lowercased `normalizeRepoPath` key as a fallback ONLY when unambiguous
 * (exactly one dirty path folds to it). The fold tier is what makes a
 * <!-- comment-citation-exempt: illustrative case-variant paths -->
 * declared `./Src/Foo.ts` match git's `src/Foo.ts` on win32; the exact tier +
 * ambiguity guard is what stops a case-SIBLING pair on a case-sensitive
 * checkout (`Foo.ts` real, `foo.ts` also real and user-dirty) from sweeping
 * the user's file in through the fold. The STAGED output is always git's
 * original-cased path string (never a normalized key — `git add` needs the
 * real on-disk case), and the exclude regexes are tested against the folded
 * key so `.ENV` / `.Audit-Tools/` casing games cannot bypass them.
 *
 * ACCEPTED RESIDUAL (inherent to declared surfaces): in the conversation-first
 * flow a declared-but-never-edited file that the USER dirties DURING the run
 * window (post-plan, pre-close) is indistinguishable from the run's own
 * hand-applied edit — `run_start_dirty` only fences dirt that predates the
 * run. Closing it fully requires per-edit git ground truth, which that flow
 * does not have.
 */
export async function collectStagingFiles(
  root: string,
  manifest: string[],
  deliverables: string[] = [],
): Promise<StagingSelection> {
  const entries = [...manifest, ...deliverables];
  // Two-tier membership: EXACT (case-preserving) match first; the lowercased
  // normalizeRepoPath key only as a fallback, and only when it is UNAMBIGUOUS —
  // i.e. exactly one currently-dirty path folds to that key. On a
  // case-sensitive checkout two REAL files can differ only by case
  // (Foo.ts / foo.ts); a fold-only match would admit the user's case-sibling
  // of a manifest file into the commit — the exact over-inclusion this
  // function exists to prevent. An ambiguous fold therefore stages only the
  // exact-cased match (or none), never both.
  const exactKeys = new Set(entries.map(repoPathExactKey));
  const foldedKeys = new Set(entries.map(normalizeRepoPath));
  const exactDeliverableKeys = new Set(deliverables.map(repoPathExactKey));
  const foldedDeliverableKeys = new Set(deliverables.map(normalizeRepoPath));
  const dirty = [...(await stagedAndUntracked(root))];
  const foldedDirtyCount = new Map<string, number>();
  for (const f of dirty) {
    const k = normalizeRepoPath(f);
    foldedDirtyCount.set(k, (foldedDirtyCount.get(k) ?? 0) + 1);
  }
  const unambiguous = (foldedKey: string): boolean =>
    (foldedDirtyCount.get(foldedKey) ?? 0) === 1;
  const files: string[] = [];
  const leftover: string[] = [];
  for (const f of dirty) {
    const exact = repoPathExactKey(f);
    const folded = normalizeRepoPath(f);
    if (ENV_EXCLUDE_PATTERN.test(folded)) continue;
    const isDeliverable =
      exactDeliverableKeys.has(exact) ||
      (foldedDeliverableKeys.has(folded) && unambiguous(folded));
    if (AUDIT_TOOLS_EXCLUDE_PATTERN.test(folded) && !isDeliverable) continue;
    const inManifest =
      exactKeys.has(exact) || (foldedKeys.has(folded) && unambiguous(folded));
    if (inManifest) {
      files.push(f); // original-cased git path — never a normalized key
    } else {
      leftover.push(f);
    }
  }
  return { files: files.sort(), leftover: leftover.sort() };
}

/**
 * Case-PRESERVING repo-path comparison key (forward slashes, `./` stripped) —
 * the exact-match tier of `collectStagingFiles`'s two-tier membership. The
 * lowercased `normalizeRepoPath` remains the fold-fallback tier.
 */
function repoPathExactKey(path: string): string {
  return normalizeRepoRelPath(path.trim());
}

/**
 * Generate a commit message derived from item summaries and finding titles.
 * Falls back to a generic message when there are no findings to summarize.
 */
function generateCommitMessage(state: RemediationState): string {
  const resolved = (state.plan?.units ?? []).filter(unit => {
    const item = state.items?.[unit.id];
    return item && isVerifiedCompleteStatus(item.status);
  });
  if (resolved.length === 0) return "Remediation complete";
  const titles = resolved.slice(0, 3).map(unit => unit.title).join(", ");
  return `Fix: ${titles}${resolved.length > 3 ? ` (+${resolved.length - 3} more)` : ""}`;
}

/**
 * Actions that require user confirmation before executing. `custom` is not
 * here: its command is host-authored (attached on the confirmed intent
 * checkpoint as `closing_custom_command`, owner decision 92b0e2dd7cfdc06d, or
 * by hand on `closing_plan.custom_command`), and writing the command IS the
 * authorization.
 */
const PREVIEW_ACTIONS = new Set<string>(["commit", "push", "open-pr", "publish"]);

/**
 * Check whether the closing action needs a confirmation preview. Returns the
 * preview data if confirmation is needed, or undefined if the action may
 * proceed immediately (pre_authorized, action === 'none'/'tag'/'custom', or
 * no files to stage).
 */
async function checkClosingPreview(
  state: RemediationState,
  options: OrchestratorOptions,
): Promise<ClosingActionPreview | undefined> {
  admitRemediationDirtyBaseline(state);
  const closingPlan = state.closing_plan!;
  if (closingPlan.pre_authorized === true) return undefined;
  if (!PREVIEW_ACTIONS.has(closingPlan.action)) return undefined;
  const { files, leftover } = await collectStagingFiles(
    options.root,
    resolveEditSurfaceManifest(state),
    toolDeliverablePaths(options),
  );
  if (isDeliveryAction(closingPlan.action) && files.length === 0) return undefined;
  const commitMessage = generateCommitMessage(state);
  const preview = {
    action: closingPlan.action,
    ...(closingPlan.custom_command ? { custom_command: closingPlan.custom_command } : {}),
    files,
    commit_message: commitMessage,
    ...(leftover.length > 0 ? { leftover_files: leftover } : {}),
  };
  if (options.finalizeClosing && closingPlan.closing_action_preview &&
      JSON.stringify(preview) === JSON.stringify(closingPlan.closing_action_preview)) {
    if (!isDeliveryAction(closingPlan.action)) closingPlan.pre_authorized = true;
    return undefined;
  }
  return preview;
}

/**
 * Commit exactly the closing `files`, never another staged path.
 *
 * The normal form is a pathspec'd commit. Git cannot take one when two of the
 * paths differ only by case on a case-insensitive checkout (a case-only
 * rename): it refuses "will not add file alias". The whole index is then the
 * only commit that records the rename — and it is taken ONLY when nothing
 * outside `files` is staged. Otherwise the close refuses with the reason
 * recorded, rather than sweep the user's staged work into its commit.
 */
async function commitClosingFiles(
  root: string,
  files: readonly string[],
  message: string,
  run: (command: string, args: string[], finishesAction?: boolean) => Promise<boolean>,
  commands: ClosingCommandResult[],
  finishesAction: boolean,
  literal = false,
): Promise<boolean> {
  const foldCollision = new Set(files.map(normalizeRepoPath)).size < files.length;
  if (!foldCollision) {
    return run("git", [...(literal ? ["--literal-pathspecs"] : []), "commit", "-m", message, "--", ...files], finishesAction);
  }
  const listed = await readGitPathList(root,
    ["diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=none", "-z"],
    { timeout: CLOSING_CHILD_DEADLINE_MS, windowsHide: true },
  );
  const own = new Set(files);
  const foreign = listed.ok ? listed.paths.filter(path => !own.has(path)) : null;
  if (foreign === null || foreign.length > 0) {
    commands.push({
      command: [],
      exit_code: null,
      stderr:
        "closing commit refused: a case-only rename cannot be committed by path, and the index " +
        (foreign === null
          ? "could not be listed to prove nothing else is staged"
          : `also holds staged paths outside this run: ${foreign.join(", ")}`) +
        ". Commit the rename by hand, or unstage those paths and re-run the close.",
    });
    return false;
  }
  return run("git", ["commit", "-m", message], finishesAction);
}

/**
 * Execute the run's closing action.
 *
 * ASYNC because every command it spawns is awaited — see
 * {@link runTrackedCommand} for why a synchronous child under the held phase
 * lock is a liveness hazard rather than a style preference.
 */
export async function executeClosingAction(
  state: RemediationState,
  options: ClosingOptions,
  recordCommand?: (receipts: ClosingCommandResult[], inFlight: string[] | null, terminal?: ClosingResult) => Promise<void>,
  prepare?: LocalPreparation,
  verifiedTagTarget?: string,
  verifiedCommitScope?: readonly string[],
): Promise<ClosingResult> {
  admitRemediationDirtyBaseline(state);
  const action = state.closing_plan!.action;
  if (action === "none") {
    return {
      contract_version: "remediate-code-closing-result/v1alpha1",
      action,
      status: "skipped",
      commands: [],
    };
  }

  const commands: ClosingCommandResult[] = [];
  let leftoverFiles: string[] = [];
  const resultForReceipts = (): ClosingResult => ({
    contract_version: "remediate-code-closing-result/v1alpha1",
    action: prepare ? "commit" : action,
    status: commands.every(isSuccess) ? "success" : "failed",
    commands,
    ...(leftoverFiles.length > 0 ? { leftover_files: leftoverFiles } : {}),
  });
  const run = async (command: string, args: string[], finishesAction = false): Promise<boolean> => {
    const argv = [command, ...args];
    await recordCommand?.(commands, argv);
    const result = await closeCommand(options, argv);
    commands.push(result);
    // A timeout or signal is not a receipt of the affected destination.
    if (result.exit_code === null) {
      await recordCommand?.(commands, argv);
    } else if (finishesAction || !isSuccess(result)) {
      // Promote actual terminal command receipts directly into report recovery.
      // There is no intermediate "all commands recorded, but outcome unknown".
      await recordCommand?.(commands, null, resultForReceipts());
    } else {
      await recordCommand?.(commands, null);
    }
    return isSuccess(result);
  };

  if (action === "commit" || action === "push" || action === "open-pr") {
    // Recomputed here (not reused from the preview) so a file the user
    // touched between preview and execute is re-observed — but ONLY within
    // the same manifest ∪ deliverables the preview used, never a wider sweep
    // (see collectStagingFiles's doc comment: this is the TOCTOU fix, not a
    // TOCTOU reintroduction).
    const staging = await collectStagingFiles(
      options.root,
      resolveEditSurfaceManifest(state),
      toolDeliverablePaths(options),
    );
    leftoverFiles = staging.leftover;
    const files = staging.files;
    if (verifiedCommitScope && stableStringify(files) !== stableStringify(verifiedCommitScope)) {
      throw new RemediationPlanAuthorityError("Closing scope changed during verification; no files were staged. Reverify the current candidate.");
    }
    if (isDeliveryAction(action) && (!prepare || stableStringify(files) !== stableStringify(prepare.files))) {
      return deliveryFailure(action, [], "Nothing was delivered: local preparation was unavailable or the staging scope changed.");
    }
    // Nothing to stage → vacuous success: no commit, push, or PR is attempted,
    // so `commands` stays empty and the status is success.
    if (files.length === 0) {
      console.warn("No modified files to stage — skipping commit.");
      return resultForReceipts();
    }
    const commitMessage = state.closing_plan!.closing_action_preview?.commit_message
      ?? generateCommitMessage(state);
    // Awaited stepwise so the `&&` short-circuit survives the async migration:
    // a promise is truthy, so a bare `a() && b()` over async runs would have
    // run BOTH commands and dropped the failure gate.
    //
    // The commit carries the SAME pathspec as the add. Without it, git records
    // the whole index, so a path the user staged before the close (reported as
    // `leftover`, never added here) would ride into this commit. With it, git
    // commits only these paths and leaves the user's other staged entries
    // staged and untouched.
    //
    // A path gone from the working tree is a DELETION, and `git add` refuses it
    // outright ("pathspec did not match") once the deletion is already staged —
    // a `git rm`, or the old half of a `git mv`. `git rm --cached` records the
    // deletion when the index still holds the path and is a no-op when it does
    // not, so every manifest path reaches the commit without failing the add.
    const present = files.filter((file) => existsSync(join(options.root, file)));
    const absent = files.filter((file) => !present.includes(file));
    const literal = prepare ? ["--literal-pathspecs"] : [];
    const staged =
      (present.length === 0 || (await run("git", [...literal, "add", "--", ...present]))) &&
      (absent.length === 0 ||
        (await run("git", [...literal, "rm", "--cached", "--ignore-unmatch", "-q", "--", ...absent])));
    if (staged) await commitClosingFiles(options.root, files, commitMessage, run, commands, action === "commit" || !!prepare, !!prepare);
  } else if (action === "publish") {
    await run("npm", ["publish"], true);
  } else if (action === "tag") {
    if (!verifiedTagTarget) throw new Error("No verified commit is available for the closing tag.");
    await run("git", ["tag", AUTO_REMEDIATION_TAG, verifiedTagTarget], true);
  } else if (action === "custom") {
    const custom = state.closing_plan!.custom_command;
    if (custom?.length) {
      await run(custom[0], custom.slice(1), true);
    } else {
      // A chosen `custom` with no command attached must never read as a green
      // no-op: nothing ran, and the result says so. `custom` is reachable from
      // the checkpoint since owner decision 92b0e2dd7cfdc06d.
      commands.push({
        command: [],
        exit_code: null,
        stderr: "closing action `custom` has no custom_command attached — nothing was run",
      });
    }
  }

  return resultForReceipts();
}


/**
 * Run the plan's combined test suite over the fully merged post-remediation
 * state. Returns pass/fail plus the failure-output tail. No test_command =>
 * `ran:false` (never-ran, distinct from a real pass) — `passed` still reports
 * `true` so existing gates that fold `combinedTest.passed` into `fullyGreen`
 * keep their vacuously-green behavior for a run with no configured suite;
 * `ran` is what lets a caller (buildVerificationReport's trace) tell the two
 * apart rather than rendering "combined test suite passed" for a suite that
 * never executed.
 *
 * The declared command passes the single-invocation shape gate BEFORE any
 * spawn — the same rule that guards a block's `targeted_commands`. A command
 * that chains, redirects or substitutes is REFUSED as a non-run
 * (`ran:false, passed:false`), never executed and never silently treated as a
 * pass, so a malformed suite declaration fails the close rather than handing a
 * shell an extra process.
 *
 * ⚠ BEHAVIOUR CHANGE, and a NARROWING — declarations this used to run now fail
 * the close instead. The gate refuses `' \ ^ % $` and backtick in EVERY
 * position, so two shapes that `shell: true` accepted are now refused outright:
 *
 *   - an absolute Windows interpreter/script path (`C:\Program
 *     Files\nodejs\node.exe …`) — backslashes;
 *   - a single-quoted argument (`pytest -k 'not slow'`, `node -e "x('y')"`).
 *
 * Both are re-expressible: use the bare shim name (`node`, `npm`) and let
 * `resolveExecArgv` find it, and pass an argument as a DOUBLE-quoted token
 * rather than a nested single-quoted literal. The refusal is deliberate — a
 * declaration whose meaning depends on which shell reads it is exactly what the
 * shape rule exists to reject — but it IS a migration for anyone whose
 * `test_command` / `e2e_command` carries either shape.
 *
 * ASYNC, and that is the point: the close phase holds the state lock across
 * this call, and a synchronous child blocks the event loop for the whole spawn
 * — starving the lock's own mtime heartbeat until a live lock reads as stale
 * and is stolen mid-close. Awaiting {@link runTrackedAsync} keeps the loop
 * turning for the entire suite.
 */
export async function runCombinedTestSuite(
  state: RemediationState,
  options: ClosingOptions,
): Promise<CombinedTestResult> {
  console.log("Running full test suite on combined post-remediation state...");
  if (!state.plan?.test_command) {
    return { ran: false, passed: true, duration_ms: 0, output: "" };
  }
  const suiteName = state.plan.test_command;

  if (commandLeavesDeclaredShape(suiteName)) {
    return {
      ran: false,
      passed: false,
      suite_name: suiteName,
      duration_ms: 0,
      output: `refused: the declared test_command leaves the single-invocation command shape: ${suiteName}`,
    };
  }

  const startedAt = Date.now();
  if (state.plan.test_command_source === "project_facts") {
    await options.assertOwnership?.();
    const admitted = await runAdmittedProjectTestCommand(parseCommandString(suiteName), options.root, {
      timeoutMs: CLOSING_CHILD_DEADLINE_MS,
    });
    if (!admitted.admitted) {
      return { ran: false, passed: false, suite_name: suiteName, duration_ms: 0, output: admitted.refusal_reason ?? "refused" };
    }
    const passed = admitted.exit_code === 0 && !admitted.timed_out && !admitted.spawn_error;
    return {
      ran: true,
      passed,
      exit_code: admitted.exit_code,
      suite_name: suiteName,
      duration_ms: Date.now() - startedAt,
      output: passed ? "" : admittedFailureOutput(admitted, "default test command", CLOSING_CHILD_DEADLINE_MS),
    };
  }
  // argv, never a shell string: the shape gate admits only single invocations,
  // and `resolveExecArgv` inside the shared runner is what makes an `npm`/`npx`
  // shim resolve on win32 without one.
  await options.assertOwnership?.();
  const result = await runTrackedAsync(parseCommandString(suiteName), {
    cwd: options.root,
    windowsHide: true,
    timeout: CLOSING_CHILD_DEADLINE_MS,
  });
  const durationMs = Date.now() - startedAt;
  if (trackedTestPassed(result)) {
    return { ran: true, passed: true, exit_code: result.status, suite_name: suiteName, duration_ms: durationMs, output: "" };
  }
  const output = combinedOutputTail(result);
  return { ran: true, passed: false, exit_code: result.status, suite_name: suiteName, duration_ms: durationMs, output };
}

function trackedTestPassed(result: Awaited<ReturnType<typeof runTrackedAsync>>): boolean {
  return result.status === 0 && !result.error && result.signal == null;
}

/** Preserve the runner diagnostic even when the child logged a zero exit. */
function combinedOutputTail(result: Awaited<ReturnType<typeof runTrackedAsync>>): string {
  return [result.stdout, result.stderr, trackedExecutionDiagnostic(result)].filter(Boolean).join("\n")
    .trim()
    .slice(-FAILURE_OUTPUT_TAIL_CHARS);
}

/**
 * Parse test output to extract implicated file paths. Looks for common test
 * runner patterns (e.g. "FAIL src/foo.ts", "at src/foo.ts:12", "● foo.ts").
 */
function extractImplicatedPaths(testOutput: string): string[] {
  const paths = new Set<string>();
  // Match patterns like: FAIL src/foo.ts, at Object.<anonymous> (src/foo.ts:12),
  // src/foo.ts:12:3, ● src/foo.ts
  const pathPattern = /(?:FAIL\s+|at\s+\S+\s+\(|●\s+)?([^\s()]+\.[a-z]{1,6})(?::\d+)?/g;
  let match: RegExpExecArray | null;
  while ((match = pathPattern.exec(testOutput)) !== null) {
    // The capture always ends in `.<ext>`, so every candidate looks like a file.
    const normalized = safeAttributionPath(match[1]!);
    if (
      normalized &&
      !normalizeRepoPath(normalized).startsWith("node_modules/")
    ) {
      paths.add(normalized);
    }
  }
  return [...paths];
}

/**
 * Normalize separators without resolving path syntax. Attribution evidence is
 * untrusted test output. One common leading `./` test-runner prefix is
 * removed; every later `.` segment and every `..` segment is rejected instead
 * of being collapsed into a different block's declared scope.
 */
function safeAttributionPath(path: string): string | null {
  const withoutLeadingDot = normalizeRepoRelPath(path.trim());
  return withoutLeadingDot
    .split("/")
    .some((segment) => segment === "." || segment === "..")
    ? null
    : withoutLeadingDot;
}

/**
 * Whether a touched file `tf` and an implicated path `ip` (extracted from test
 * output, which may be a bare/partial path) refer to the same file: exact
 * match after normalization, or one is a path-SEPARATOR-anchored suffix of the
 * other. Never a bare string-suffix test — `"src/myfoo.ts".endsWith("foo.ts")`
 * is true but the two are unrelated files; anchoring the match to a `/`
 * boundary (via `normalizeRepoPath`, which also folds case/slash direction) is
 * what a real path-key join requires and a substring test does not give.
 */
function touchedPathMatchesImplicated(tf: string, ip: string): boolean {
  const safeTouched = safeAttributionPath(tf);
  const safeImplicated = safeAttributionPath(ip);
  if (!safeTouched || !safeImplicated) return false;
  const a = normalizeRepoPath(safeTouched);
  const b = normalizeRepoPath(safeImplicated);
  if (a.endsWith("/")) {
    return b.startsWith(a) || b.includes(`/${a}`);
  }
  if (a === b) return true;
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * On a combined-test failure, selectively re-block items whose allowed files
 * overlap with the failing tests' implicated paths. When attribution is
 * ambiguous (no overlap found), falls back to re-blocking all resolved items.
 * Returns whether any item was blocked — the caller transitions back to triage.
 *
 * The surface is read from the item's execution unit (`unit.allowed_files` on
 * the plan), which is the same scope the host binds an implementer to. It
 * previously read a per-item `item_spec.touched_files`;
 * nothing in production ever wrote an item_spec, so that expression was always
 * `[]`, attribution could never succeed, and the ambiguity fallback re-blocked
 * EVERY resolved item on any combined-suite failure. Reading the unit is what
 * makes the attribution arm reachable at all.
 */
export function blockResolvedItemsOnCombinedFailure(
  state: RemediationState,
  testOutput: string,
  suite: "Combined test suite" | "End-to-end tests" = "Combined test suite",
): boolean {
  const resolvedItems = Object.values(state.items ?? {}).filter(
    (i) => isVerifiedCompleteStatus(i.status),
  );
  if (resolvedItems.length === 0) return false;

  const implicatedPaths = extractImplicatedPaths(testOutput);
  const now = new Date().toISOString();
  const touchedFilesByUnit = new Map(
    (state.plan?.units ?? []).map((unit) => [unit.id, unit.allowed_files]),
  );

  // Attempt attribution: find items whose block touched an implicated path.
  let attributed: typeof resolvedItems = [];
  if (implicatedPaths.length > 0) {
    for (const item of resolvedItems) {
      const touchedFiles = touchedFilesByUnit.get(item.unit_id) ?? [];
      const overlaps = touchedFiles.some((tf) =>
        implicatedPaths.some((ip) => touchedPathMatchesImplicated(tf, ip)),
      );
      if (overlaps) attributed.push(item);
    }
  }

  const fallback = attributed.length === 0;
  const toBlock = fallback ? resolvedItems : attributed;
  const attributionNote = fallback
    ? `Attribution attempt found no touched_files overlap with failing paths [${implicatedPaths.slice(0, 5).join(", ")}]; falling back to re-blocking all resolved items.`
    : `Attributed to ${attributed.length} item(s) with overlapping touched_files [${implicatedPaths.slice(0, 5).join(", ")}].`;

  for (const item of toBlock) {
    item.status = "blocked";
    item.completed_at = now;
    item.failure_reason = `${suite} failed after remediation. ${attributionNote}${testOutput ? `\n\nTest output:\n${testOutput}` : ""}`;
  }

  return true;
}

export interface E2eTestResult {
  ran: boolean;
  exit_code?: number | null;
  passed: boolean;
  output: string;
}

/**
 * Run end-to-end tests on the fully merged state. E2e runs once here (not
 * per-block) because interdependent refactors can break e2e flows even when
 * per-item unit tests pass. Returns `{ ran: false }` when no e2e_command is
 * configured. Never throws — failure is returned as `passed: false`.
 *
 * Shape-gated and async for the same two reasons as
 * {@link runCombinedTestSuite}: a declaration that leaves the single-invocation
 * shape is REFUSED as a non-run rather than handed to a shell, and the spawn is
 * awaited so the state lock's heartbeat keeps beating while e2e runs.
 */
async function runE2eTests(
  state: RemediationState,
  options: ClosingOptions,
): Promise<E2eTestResult> {
  if (!state.plan?.e2e_command) {
    return { ran: false, passed: true, output: "" };
  }

  if (commandLeavesDeclaredShape(state.plan.e2e_command)) {
    return {
      ran: false,
      passed: false,
      output: `refused: the declared e2e_command leaves the single-invocation command shape: ${state.plan.e2e_command}`,
    };
  }

  console.log("Running end-to-end tests on combined post-remediation state...");
  if (state.plan.e2e_command_source === "project_facts") {
    await options.assertOwnership?.();
    const admitted = await runAdmittedProjectE2eCommand(parseCommandString(state.plan.e2e_command), options.root, {
      timeoutMs: CLOSING_CHILD_DEADLINE_MS,
    });
    if (!admitted.admitted) return { ran: false, passed: false, output: admitted.refusal_reason ?? "refused" };
    const passed = admitted.exit_code === 0 && !admitted.timed_out && !admitted.spawn_error;
    return {
      ran: true,
      passed,
      exit_code: admitted.exit_code,
      output: passed ? "" : admittedFailureOutput(admitted, "default e2e command", CLOSING_CHILD_DEADLINE_MS),
    };
  }
  await options.assertOwnership?.();
  const e2eResult = await runTrackedAsync(
    parseCommandString(state.plan.e2e_command),
    {
      cwd: options.root,
      windowsHide: true,
      timeout: CLOSING_CHILD_DEADLINE_MS,
    },
  );
  const e2ePassed = trackedTestPassed(e2eResult);
  if (!e2ePassed) {
    const e2eOutput = combinedOutputTail(e2eResult);
    return { ran: true, passed: false, exit_code: e2eResult.status, output: e2eOutput };
  }
  console.log("End-to-end tests passed.");
  return { ran: true, passed: true, output: "" };
}

interface ResolvedReportEntry {
  unit_id: string;
  summary: string;
  verification_evidence?: string[];
}
interface RationaleReportEntry {
  unit_id: string;
  rationale: string;
}
interface ReportEntries {
  resolved: ResolvedReportEntry[];
  verifiedNoChange: ResolvedReportEntry[];
  inappropriate: RationaleReportEntry[];
  ignored: RationaleReportEntry[];
  blocked: RationaleReportEntry[];
}

/**
 * Partition the terminal items into the report's resolved / verified-no-change
 * / inappropriate / ignored buckets, using the evidence accepted with each unit.
 */
function collectReportEntries(
  state: RemediationState,
): ReportEntries {
  const entries: ReportEntries = {
    resolved: [],
    verifiedNoChange: [],
    inappropriate: [],
    ignored: [],
    blocked: [],
  };
  for (const item of Object.values(state.items ?? {})) {
    if (isVerifiedCompleteStatus(item.status)) {
      const unit = state.plan?.units.find((u) => u.id === item.unit_id);
      const title = unit?.title ?? item.unit_id;
      const entry: ResolvedReportEntry = {
        unit_id: item.unit_id,
        summary: title,
        verification_evidence: item.host_result_evidence,
      };
      if (item.status === "resolved_no_change") {
        entries.verifiedNoChange.push(entry);
      } else {
        entries.resolved.push(entry);
      }
    } else if (item.status === "deemed_inappropriate") {
      entries.inappropriate.push({
        unit_id: item.unit_id,
        rationale: item.failure_reason ?? "Deemed inappropriate",
      });
    } else if (item.status === "ignored") {
      entries.ignored.push({
        unit_id: item.unit_id,
        rationale: item.failure_reason ?? "Ignored by user",
      });
    } else if (item.status === "blocked") {
      entries.blocked.push({
        unit_id: item.unit_id,
        rationale: item.failure_reason ?? "Blocked",
      });
    }
  }
  return entries;
}

/** One resolved or verified-no-change line of the report, with its verification lines. */
function renderResolvedEntry(entry: ResolvedReportEntry): string {
  let text = `- **${entry.unit_id}**: ${entry.summary}\n`;
  for (const check of entry.verification_evidence ?? []) {
    text += `  - *Verification*: ${check}\n`;
  }
  return text;
}

/** Project verification evidence without inheriting the close policy's vacuous pass. */
function closeSuiteEvidence({ ran, passed, output }: E2eTestResult) {
  const status = ran ? (passed ? "passed" : "failed") : (passed ? "not_configured" : "refused");
  return {
    status,
    passed: ran ? passed : null,
    ...(output ? { failure_summary: output } : {}),
  };
}

/**
 * Render `remediation-report.md` from the partitioned entries, closing action,
 * e2e result, and per-finding outcomes. Pure string builder (no I/O).
 */
export function buildRemediationReportMarkdown(
  state: RemediationState,
  entries: ReportEntries,
  closingResult: ClosingResult,
  e2eResult: E2eTestResult | undefined,
  outcomesReport: RemediationOutcomesReport,
  combinedTest: CombinedTestResult,
  reflections: AgentReflection[] = [],
  landingGates: LandingGateVerifyOutcome = { commands: [], gates: [], passed: true },
): string {
  let reportContent = `# Remediation Report\n\n`;

  if (outcomesReport.request_outcome) {
    const request = outcomesReport.request_outcome;
    reportContent += `## Request outcome\n\n${request.status}: ${request.reason}\n`;
    for (const evidence of request.evidence) reportContent += `- ${evidence}\n`;
    reportContent += "\n";
  }
  const executionUnits = outcomesReport.execution_outcomes;
  const completedUnits = executionUnits.filter(unit => unit.status === "resolved" || unit.status === "resolved_no_change").length;
  const skippedUnits = executionUnits.filter(unit => unit.status === "ignored" || unit.status === "deemed_inappropriate").length;
  reportContent += `## Execution units\n\n${executionUnits.length} unit(s): ${completedUnits} verified complete, ${skippedUnits} skipped, ${executionUnits.length - completedUnits - skippedUnits} unfinished.\n\n`;
  for (const unit of executionUnits) {
    reportContent += `- **${unit.unit_id}** ${unit.title}: ${unit.status}${unit.reason ? ` — ${unit.reason}` : ""}\n`;
  }
  if (!executionUnits.length) reportContent += "No execution units were required.\n";
  reportContent += "\n";

  // Host results are accepted only after the claimed commit is mechanically
  // corroborated as reachable from HEAD. A no-change/skip-only run has no
  // changed commit to review.
  if (entries.resolved.length > 0) {
    reportContent += `## Review\n\nAll code changes were accepted through the provider-neutral host handoff and corroborated as landed commits reachable from the repository HEAD. Review the resulting diff and commit history.\n\n`;
  }

  const resultReviews = outcomesReport.execution_outcomes.filter(outcome => outcome.conformance_review);
  if (outcomesReport.contract_reviews?.length || resultReviews.length) {
    reportContent += `## Declared Review Context\n\nThese are host-declared review contexts bound to accepted artifacts/results, not verified reviewer identities.\n\n`;
    for (const review of outcomesReport.contract_reviews ?? []) {
      reportContent += `- ${review.role} (${review.artifact}): required ${review.requirement}; declared ${review.review.mode}. ${review.review.reason}\n`;
    }
    for (const outcome of resultReviews) {
      const review = outcome.conformance_review!;
      reportContent += `- ${outcome.unit_id} conformance: required independent; declared ${review.review.mode}. ${review.summary}\n`;
    }
    reportContent += "\n";
  }

  reportContent += `## Resolved — Changed Files\n\n`;
  if (entries.resolved.length === 0) {
    reportContent += `None.\n`;
  } else {
    for (const entry of entries.resolved) reportContent += renderResolvedEntry(entry);
  }

  if (entries.verifiedNoChange.length > 0) {
    reportContent += `\n## Verified Already Correct (no changes made)\n\n`;
    for (const entry of entries.verifiedNoChange) reportContent += renderResolvedEntry(entry);
  }

  if (entries.inappropriate.length > 0) {
    reportContent += `\n## Deemed Inappropriate\n\n`;
    for (const entry of entries.inappropriate) {
      reportContent += `- **${entry.unit_id}**: ${entry.rationale}\n`;
    }
  }

  if (entries.ignored.length > 0) {
    reportContent += `\n## Ignored\n\n`;
    for (const entry of entries.ignored) {
      reportContent += `- **${entry.unit_id}**: ${entry.rationale}\n`;
    }
  }

  const coverageEntries = state.plan_coverage?.entries ?? [];
  const skippedByCheckpoint = coverageEntries.filter(
    (e) => e.disposition === "dropped_by_checkpoint",
  );
  if (skippedByCheckpoint.length > 0) {
    reportContent += `\n## Skipped by Intent Checkpoint\n\n`;
    reportContent += `${skippedByCheckpoint.length} finding(s) were excluded from remediation by the intent checkpoint (severity/lens/package/theme filters or excluded scope):\n`;
    for (const entry of skippedByCheckpoint) {
      reportContent += `- **${entry.finding_id}**${entry.title ? `: ${entry.title}` : ""}\n`;
    }
  }

  const droppedByGrounding = coverageEntries.filter(
    (e) => e.disposition === "dropped_phantom_paths",
  );
  if (droppedByGrounding.length > 0) {
    reportContent += `\n## Dropped by Grounding\n\n`;
    reportContent += `${droppedByGrounding.length} extracted finding(s) were dropped because every cited path was phantom (does not exist in this repository):\n`;
    for (const entry of droppedByGrounding) {
      const phantoms = entry.phantom_paths_removed?.join(", ");
      reportContent += `- **${entry.finding_id}**${entry.title ? `: ${entry.title}` : ""}${phantoms ? ` (cited: ${phantoms})` : ""}\n`;
    }
  }

  const ungroundedEvidence = coverageEntries.filter(
    (e) => e.disposition === "planned" && e.evidence_grounded === false,
  );
  if (ungroundedEvidence.length > 0) {
    reportContent += `\n## Ungrounded Evidence\n\n`;
    reportContent += `${ungroundedEvidence.length} planned finding(s) carried no evidence citing a real repo path and were downgraded to low confidence:\n`;
    for (const entry of ungroundedEvidence) {
      reportContent += `- **${entry.finding_id}**${entry.title ? `: ${entry.title}` : ""}\n`;
    }
  }

  reportContent += `\n## Closing Action\n\nAction: ${state.closing_plan!.action}\n`;
  reportContent += `Status: ${closingResult.status}\n`;
  if (closingResult.nondelivery_reason) {
    reportContent += closingResult.nondelivery_reason + "\n";
  } else if (closingResult.status === "failed") {
    reportContent += "A command failed. This does not establish that the destination was unchanged.\n";
  }
  if (closingResult.reconciliation) {
    const { disposition, note } = closingResult.reconciliation;
    reportContent += "Report-only reconciliation (" + disposition + "): no closing command was repeated, and tool verification of the action outcome is unavailable.\n";
    reportContent += "Operator note: " + note + "\n";
  }
  if (closingResult.observed_git_ref) {
    const { ref, object_id } = closingResult.observed_git_ref;
    reportContent += `Reconciled from the actual local Git ref: \`${ref}\` points to \`${object_id}\`; no command was repeated.\n`;
  }

  // V2 staging-manifest fix, finding 3: leftover (untouched user dirt) must be
  // visible in the HUMAN report too — on a pre_authorized/autonomous run there
  // is no interactive preview, so this section is the only place the user sees
  // what the close deliberately did not commit.
  if (closingResult.leftover_files?.length) {
    reportContent += `\n## Files Left Untouched (not part of this run's edit surface)\n\n`;
    reportContent += `${closingResult.leftover_files.length} dirty file(s) were NOT staged or committed because they are outside this run's edit-surface manifest (pre-existing or unrelated changes — yours to keep, commit, or discard):\n\n`;
    for (const f of closingResult.leftover_files) {
      reportContent += `- \`${f}\`\n`;
    }
  }

  // The tool-owned repository gate, ALWAYS rendered. A run whose gate was
  // scoped out, suppressed, or never reached used to produce a report identical
  // to one written after a green floor — "the suite passed" and "no suite ran"
  // were the same document. Every branch below names which happened.
  // The SPLIT is `carriesGateVerdict`, NOT `outcome === "executed"`. A `history`
  // outcome carries a REAL verdict — a judge ruled on this exact tree content —
  // so branching on the executed literal sent it to the not-run arm, which
  // printed "the repository floor did NOT run (0 commands) … This is not a pass"
  // directly beside a `commands_run` of 4, contradicting itself in one section.
  // The question the render asks is the one the shared predicate answers: did
  // anything JUDGE this tree? Only the not-run kinds get the not-a-pass
  // sentence, and the predicate — not a second literal list here — is what draws
  // that line.
  const gate = outcomesReport.final_gate;
  reportContent += `\n## Repository Gate\n\n`;
  if (gate.outcome === "executed") {
    reportContent += `Outcome: executed — the repository build/typecheck/test floor RAN (${gate.commands_run} command(s)) and ${gate.passed ? "PASSED" : "FAILED"}.\n`;
  } else if (carriesGateVerdict(gate.outcome)) {
    // Reached only for a verdict-bearing kind that is NOT `executed` — i.e.
    // `history`, told apart from `executed` because the FACT is distinct: the
    // floor ran, on this same tree content, and this evaluation was served its
    // recorded verdict instead of re-spawning it. Saying "RAN" would claim a
    // judge executed in this evaluation; saying "did NOT run" would claim the
    // tree is unjudged. Neither is true.
    reportContent += `Outcome: ${gate.outcome} — the repository floor ran on an UNCHANGED tree and this evaluation was served the recorded verdict (${gate.commands_run} command(s) held by that record), which ${gate.passed ? "PASSED" : "FAILED"}.\n`;
  } else if (gate.outcome === "absent") {
    reportContent += `Outcome: absent — NO gate outcome was recorded for this run, so nothing here corroborates it. This is not a pass.\n`;
  } else {
    // Reachable only for a kind `carriesGateVerdict` rejects — i.e. a gate that
    // ran nothing. Stated as its own line rather than folded into the `absent`
    // sentence above, which is about the RECORD being missing, not the floor.
    reportContent += `Outcome: ${gate.outcome} — the repository floor did NOT run (0 commands), so nothing here corroborates this run. This is not a pass.\n`;
  }
  if (gate.reason) reportContent += `Reason: ${gate.reason}\n`;
  if (gate.scope) reportContent += `Scope: ${gate.scope}\n`;

  // The run's recovery record, ALWAYS rendered — the same reason the gate
  // section is: a run whose submission had to be readmitted through a recovery
  // verb ran at a LOWER evidence bar than the normal lane's, and until this
  // section existed that run produced a report identical to a clean one. The
  // ledger has recorded every one of these since it was written; this is the
  // human render of the read that finally consumes it.
  reportContent += `\n## Recovery\n\n`;
  const recoveryLabel = (kind: RecoveryMark["kind"]): string =>
    kind === "accepted_via_recovery"
      ? "Accepted via recovery (a corroboration check was relaxed)"
      : "Recovered by hand (re-landed through the recovery verb)";
  const marks: Array<RecoveryMark> = [
    ...outcomesReport.recovery.accepted_via_recovery,
    ...outcomesReport.recovery.recovered_by_hand,
  ];
  if (outcomesReport.recovery.read_error !== undefined) {
    reportContent += `Recovery report incomplete. The submission ledger could not be read: ${outcomesReport.recovery.read_error}\nRepair the ledger and run next-step to retry reporting.\n`;
  } else if (marks.length === 0 && outcomesReport.recovery.dropped_lines === 0) {
    reportContent += `None — no submission was readmitted; every accepted submission passed the normal lane's checks.\n`;
  } else if (marks.length > 0) {
    reportContent += `${marks.length} submission(s) were READMITTED after the normal lane did not accept them. Findings fixed through a recovered submission are less corroborated than the rest of this run's:\n\n`;
    for (const mark of marks) {
      reportContent += `- \`${mark.submission_id}\` (lane \`${mark.lane}\`): ${recoveryLabel(mark.kind)}${mark.issue_code ? ` — \`${mark.issue_code}\`` : ""}\n`;
    }
  }
  if (outcomesReport.recovery.dropped_lines > 0) {
    reportContent += `\nWarning: ${outcomesReport.recovery.dropped_lines} ledger line(s) could not be read (torn, or written by another release), so an unread recovery event may be missing from this section.\n`;
  }

  if (e2eResult !== undefined) {
    const evidence = closeSuiteEvidence(e2eResult);
    reportContent += `\n## End-to-End Tests\n\nEnd-to-end tests: ${evidence.status.replace("_", " ")}\n`;
    if (evidence.failure_summary) reportContent += `\n\`\`\`\n${evidence.failure_summary}\n\`\`\`\n`;
  }

  const o = outcomesReport.by_outcome;
  reportContent += `\n## Remediation Outcomes\n\n`;
  const labels: Record<RemediationOutcomeStatus, string> = {
    resolved: "resolved", verified_no_change: "verified already correct", inappropriate: "deemed inappropriate",
    ignored: "ignored", blocked: "blocked", pending: "pending", deferred: "deferred",
    verified_already_fixed: "verified already fixed", refuted: "refuted",
  };
  reportContent += `Of ${outcomesReport.total} finding(s): ${OUTCOME_KEYS.map(key => `${o[key]} ${labels[key]}`).join(", ")}.\n`;
  const lensNames = Object.keys(outcomesReport.by_lens).sort();
  if (lensNames.length > 0) {
    reportContent += `\nBy lens:\n`;
    for (const lens of lensNames) {
      const counts = outcomesReport.by_lens[lens]!;
      const parts = OUTCOME_KEYS.filter((key) => (counts[key] ?? 0) > 0).map(
        (key) => `${key} ${counts[key]}`,
      );
      reportContent += `- ${lens}: ${parts.join(", ")}\n`;
    }
  }

  // Item C — mechanical re-verify summary (render of the per-outcome
  // `mechanical_verification` field; present only when the leg ran).
  const mechanical = outcomesReport.outcomes.filter((o) => o.mechanical_verification);
  if (mechanical.length > 0) {
    const count = (status: string) =>
      mechanical.filter((o) => o.mechanical_verification!.status === status).length;
    reportContent += `\nMechanical re-verify (analyzer-born findings): ${count("verified_mechanically")} verified by analyzer re-run, ${count("lead_persists")} lead(s) persisting, ${count("skipped")} skipped (coverage or comparable scope/config not established).\n`;
  }

  const waveReviews = state.wave_simplifications ?? [];
  if (waveReviews.length) {
    reportContent += "\n## Combined-wave simplification\n\n" + waveReviews.map(wave =>
      `- ${wave.integrated.slice(0, 12)}: ${wave.response?.disposition ?? "pending"} — ${wave.response?.note ?? "No response was recorded"}`,
    ).join("\n") + "\n";
  }

  const combined = closeSuiteEvidence(combinedTest);
  reportContent += `\nCombined test suite: ${combined.status.replace("_", " ")}\n`;
  if (combinedTest.executed_command) {
    reportContent += `Combined evidence: guarded build and terminal \`${combinedTest.executed_command}\` from the final floor.\n`;
  }
  if (combined.status === "failed") {
    reportContent += "\n## Combined Test Suite Failure\n\nThe full test suite failed after remediation. No items with a resolved status were available to re-block, so the run completed, but the following failure was recorded:\n";
  }
  if (combined.failure_summary) reportContent += `\n\`\`\`\n${combined.failure_summary}\n\`\`\`\n`;

  // THE LANDING GATES. Every discovered gate is reported, not only the failures:
  // a reader has to be able to tell "the tree-wide gates ran and passed" from
  // "no gate was ever run", and an absent gate set is a real fact about a target
  // repository that declares none (see `verifyLandingGates`).
  reportContent += `\n## Landing Gates (advisory)\n\n${LANDING_GATE_EFFECT}\n\n`;
  if (landingGates.commands.length === 0) {
    reportContent +=
      "No landing gates were discovered: this repository's `package.json` scripts declare none of the gate roles this tool knows.\n";
  } else {
    for (const gate of landingGates.gates) {
      reportContent += `- \`${gate.command}\` — ${gate.passed ? "passed" : "**FAILED**"}${gate.refuses ? ` (refuses ${gate.refuses})` : ""}\n`;
      if (gate.reused_from) reportContent += `  - Reused observation from ${gate.reused_from}; wrapper not rerun.\n`;
      if (!gate.passed) {
        if (gate.spawn_error) reportContent += `  - ${gate.spawn_error}\n`;
        if (gate.output) reportContent += `\n\`\`\`\n${gate.output}\n\`\`\`\n`;
      }
    }
  }

  // Opt-in worker reflections, aggregated into the same "Process Feedback"
  // section audit-code renders (parity). Empty → no section.
  const feedbackLines = renderProcessFeedbackSection(reflections);
  if (feedbackLines.length > 0) {
    reportContent += `\n${feedbackLines.join("\n")}`;
  }

  return reportContent;
}

/** On a fully-green close, remove only transient evidence that was archived. */
async function cleanupArchivedCloseScratch(
  options: ClosingOptions,
  completeState: RemediationState,
  combinedTest: CombinedTestResult,
  e2eResult: E2eTestResult,
  closingResult: ClosingResult,
  runLogger: RunLogger | undefined,
  landingGates: LandingGateVerifyOutcome,
  sourceOutcomes: RemediationOutcomesReport,
  floorPassed = false,
): Promise<boolean> {
  // Only clean archived scratch on a fully-green close. When any test or
  // closing action failed, preserve the original evidence for diagnosis.
  //
  // Force-close guard: a `blocked` or `abandoned` item means the run did NOT
  // fully succeed. It reaches close that way through triage exhausting an item's
  // retries, an operator halt, or the force-close backstop converting a
  // still-non-terminal item — NOT through the tool-owned gate, which no longer
  // mutates item statuses at all (a red pauses the run instead of re-blocking or
  // abandoning). The guard is unchanged and still needed; only its causes are.
  // An unset combined test command cannot mask blocked or abandoned items.
  const anyBlocked = Object.values(completeState.items ?? {}).some((it) =>
    isUnsuccessfulEndStatus(it.status),
  );
  // A closing action genuinely completed only per the single-sourced
  // classification (see closingActionCompleted): success, or the skipped
  // action=none no-op — never a skipped non-none close.
  const closingCompleted = closingActionCompleted(closingResult);
  const unresolvedSources = sourceOutcomes.outcomes.some(outcome => UNFINISHED_OUTCOMES.has(outcome.outcome));
  const unresolvedRequest = sourceOutcomes.request_outcome && UNFINISHED_OUTCOMES.has(sourceOutcomes.request_outcome.status);
  const unresolvedUnits = (completeState.plan?.units ?? []).some(unit => {
    const item = completeState.items?.[unit.id];
    return !item || !isSettledStatus(item.status);
  });
  const verificationObserved = hasPassingCloseVerification(combinedTest, e2eResult, floorPassed);
  const fullyGreen =
    verificationObserved &&
    combinedTest.passed &&
    e2eResult.passed &&
    landingGates.passed &&
    closingCompleted &&
    sourceOutcomes.recovery.read_error === undefined &&
    !anyBlocked &&
    !unresolvedSources &&
    !unresolvedRequest &&
    !unresolvedUnits;

  if (!fullyGreen) {
    runLogger?.event({
      phase: "close",
      kind: "artifact_write",
      obligation: "closing",
      artifact: options.artifactsDir,
      note: `Artifacts directory preserved for diagnosis (verificationObserved=${verificationObserved}, combinedTest.passed=${combinedTest.passed}, e2e.passed=${e2eResult.passed}, landingGates.passed=${landingGates.passed}, closing=${closingResult.status}, closingAction=${closingResult.action}, anyBlocked=${anyBlocked}, unresolvedSources=${unresolvedSources}, unresolvedRequest=${Boolean(unresolvedRequest)}, unresolvedUnits=${unresolvedUnits}, recoveryReadError=${sourceOutcomes.recovery.read_error ?? "none"})`,
    });
    return true;
  }

  // Do not remove records if either archive fails, including a failed
  // per-file friction copy (best effort in the shared helper).
  const archiveFailed = (operation: string, error: unknown): false => {
    const reason = errorMessage(error);
    console.warn(`Close-out archive/cleanup could not finish; remaining artifacts are kept: ${reason}`);
    runLogger?.event({
      phase: "close",
      kind: "artifact_write",
      obligation: "closing",
      artifact: options.artifactsDir,
      note: `${operation} failed - artifacts preserved: ${reason}`,
    });
    return false;
  };
  await options.assertOwnership?.();
  let archived: string[];
  let copyFailure: string | undefined;
  let lostOwnership: { error: unknown } | undefined;
  try {
    archived = await archiveFrictionRecords({
      artifactsDir: options.artifactsDir,
      destDir: outputDirFor(options.artifactsDir),
      prefix: "remediation-friction",
      copyFile: async (...args) => {
        if (lostOwnership) throw lostOwnership.error;
        try {
          await options.assertOwnership?.();
        } catch (error) {
          lostOwnership = { error };
          throw error;
        }
        await cp(...args);
      },
      warn: message => { copyFailure ??= message; },
    });
  } catch (error) {
    return archiveFailed("friction archive", error);
  }
  if (lostOwnership) throw lostOwnership.error;
  if (copyFailure) return archiveFailed("friction archive", copyFailure);
  await options.assertOwnership?.();
  let conformanceOwnershipFailure: { error: unknown } | undefined;
  try {
    await archiveConformanceSubjects(options.artifactsDir, outputDirFor(options.artifactsDir), async () => {
      try {
        await options.assertOwnership?.();
      } catch (error) {
        conformanceOwnershipFailure = { error };
        throw error;
      }
    });
  } catch (error) {
    if (conformanceOwnershipFailure) throw conformanceOwnershipFailure.error;
    return archiveFailed("conformance evidence archive", error);
  }
  // Remove only copies proven archived. Never remove the root, live lock,
  // published steps, receipts, or unknown files under the friction path.
  for (const destination of archived) {
    const original = basename(destination).slice("remediation-friction-".length);
    await options.assertOwnership?.();
    try {
      await rm(join(options.artifactsDir, FRICTION_CAPTURE_DIRNAME, original), { force: true });
    } catch (error) {
      return archiveFailed("archived friction scratch cleanup", error);
    }
  }
  return true;
}

function hasPassingCloseVerification(
  combinedTest: CombinedTestResult,
  e2eResult: E2eTestResult | undefined,
  floorPassed: boolean,
): boolean {
  return floorPassed || (combinedTest.ran && combinedTest.passed) || (e2eResult?.ran === true && e2eResult.passed);
}

/**
 * Project accepted unit evidence onto the reviewed requirements and commands.
 * Each source finding includes its linked unit traces and its own recorded disposition.
 */
export function buildVerificationReport(
  state: RemediationState,
  _options: OrchestratorOptions,
  closingResult: ClosingResult,
  combinedTest: CombinedTestResult,
  createdAt = new Date().toISOString(),
  e2eResult?: E2eTestResult,
  testSubject?: CloseTestSubject,
  floorPassed = false,
): VerificationReport {
  const units = (state.plan?.units ?? []).map(unit => {
    const item = state.items?.[unit.id];
    const passed = !!item && isVerifiedCompleteStatus(item.status) && combinedTest.passed;
    const skipped = !!item && isSkipStatus(item.status);
    const traces: VerificationTraceEntry[] = [{
      trace_id: `${unit.id}:combined-tests`, kind: "task", label: combinedTest.suite_name ?? "combined test suite",
      evidence: [combinedTest.ran ? combinedTest.passed ? "Suite passed" : combinedTest.output : "No combined suite ran"],
      status: combinedTest.ran && combinedTest.passed ? "passed" : "failed",
    }];
    for (const requirementId of unit.requirement_ids) traces.push({
      trace_id: `${unit.id}:requirement:${requirementId}`, kind: "requirement", label: requirementId,
      evidence: [...(item?.host_result_evidence ?? [])], status: passed ? "passed" : "failed",
    });
    for (const [i, command] of unit.required_tests.entries()) traces.push({
      trace_id: `${unit.id}:command:${i}`, kind: "command", label: command,
      evidence: [...(item?.host_result_evidence ?? [])], status: passed ? "passed" : "failed",
    });
    if (closingResult.action !== "none") traces.push({
      trace_id: `${unit.id}:closing`, kind: "command", label: `closing action: ${closingResult.action}`,
      evidence: [`status=${closingResult.status}`], status: closingActionCompleted(closingResult) ? "passed" : "failed",
    });
    return {unit_id:unit.id, source_finding_ids:[...unit.source_finding_ids], traces,
      overall_status: skipped ? "skipped" as const : passed ? "passed" as const : "failed" as const};
  });
  const outcomeReport = buildRemediationOutcomesReport(state, closingResult);
  const findings: FindingVerificationTrace[] = outcomeReport.outcomes.map(outcome => ({
    finding_id: outcome.finding_id,
    traces: [
      ...units.filter(unit => unit.source_finding_ids.includes(outcome.finding_id)).flatMap(unit => unit.traces),
      ...(outcome.evidence ? [{trace_id:`${outcome.finding_id}:source-verification`, kind:"file" as const,
        label:outcome.evidence.mechanism, evidence:[`${outcome.evidence.file}:${outcome.evidence.line}`,outcome.evidence.mechanism_detail ?? ""],
        status:outcome.outcome === "verified_already_fixed" || outcome.outcome === "refuted" ? "passed" as const : "failed" as const}] : []),
      ...(outcome.reason ? [{trace_id:`${outcome.finding_id}:source-disposition`,kind:"task" as const,label:outcome.outcome,evidence:[outcome.reason],status:"failed" as const}] : []),
    ],
    overall_status: outcome.outcome === "ignored" || outcome.outcome === "inappropriate" ? "skipped"
      : UNFINISHED_OUTCOMES.has(outcome.outcome) ? "failed" : "passed",
  }));
  const requestUnfinished = outcomeReport.request_outcome && UNFINISHED_OUTCOMES.has(outcomeReport.request_outcome.status);
  const verificationObserved = hasPassingCloseVerification(combinedTest, e2eResult, floorPassed);
  const overallPassed = verificationObserved && !requestUnfinished && combinedTest.passed &&
    e2eResult?.passed !== false && closingActionCompleted(closingResult) &&
    units.every(unit => unit.overall_status !== "failed") && findings.every(finding => finding.overall_status !== "failed");
  return {
    contract_version: CONTRACT_PIPELINE_VERIFICATION_REPORT_VERSION,
    ...(state.plan?.goal_id ? {goal_id:state.plan.goal_id} : {}),
    findings, units,
    ...(testSubject && (verificationObserved ||
      typeof combinedTest.exit_code === "number" || typeof e2eResult?.exit_code === "number")
      ? { test_subject: testSubject } : {}),
    overall_status: overallPassed ? "passed" : "failed",
    created_at: createdAt,
  };
}

// sites-pinned: none - Test-suite reduction removed the bound test.
/** Closing observes reviewed context, allowing only changes explained by accepted landed work. */
async function assertClosingPlanAuthority(state: RemediationState, options: OrchestratorOptions): Promise<void> {
  const approved = await assertApprovedRuntimePlan(options.artifactsDir, state);
  const accepted = approved.canonical.plan.units.flatMap(unit => {
    const item = state.items?.[unit.id];
    return item?.host_landed_commit ? [{ allowed_files: [...unit.allowed_files], landed_commit: item.host_landed_commit }] : [];
  });
  const issues = await executionPlanContextIssues(options.root, approved.canonical, accepted);
  if (issues.length) throw new RemediationPlanAuthorityError(issues.join("; "));
}

export async function runClosePhase(
  state: RemediationState,
  options: ClosingOptions,
  runLogger?: RunLogger,
): Promise<RemediationState> {
  if (!options.assertOwnership) {
    return new StateStore(options.artifactsDir).withActiveOperator(async assertOwnership =>
      runClosePhase(state, { ...options, assertOwnership }, runLogger));
  }
  const cleanup: Array<() => Promise<void>> = [];
  try {
    return await closeWithTestSubject(state, { ...options, assertOwnership: options.assertOwnership }, cleanup, runLogger);
  } finally {
    for (const release of cleanup.reverse()) await release();
  }
}

async function closeWithTestSubject(
  state: RemediationState,
  options: ClosingOptions & { assertOwnership: () => Promise<void> },
  cleanup: Array<() => Promise<void>>,
  runLogger?: RunLogger,
): Promise<RemediationState> {
  const resumed = await retryIncompleteCloseReport(state, options, runLogger);
  if (resumed) return resumed;
  if (state.status === "complete") return state;
  admitRemediationDirtyBaseline(state);
  console.log("Running Close Phase...");

  if (!state.plan || !state.items || !state.closing_plan) {
    throw new Error(
      "Cannot run close phase: missing plan, items, or closing_plan from state.",
    );
  }

  // Check before preview, verification, state mutation, action execution or promotion.
  // sites-pinned: none - Test-suite reduction removed the bound test.
  await assertSuccessfulConformance(options.root, options.artifactsDir, state);
  await assertClosingPlanAuthority(state, options);

  // CDC-19 (advisory): a planned finding with no corresponding item in
  // state.items would be left uncounted by every module's INV-COVERAGE join
  // — a module that was blocked or never dispatched must not silently vanish
  // from the coverage set. Diagnostic-only: never throws, and a no-op unless a
  // runLogger is actually wired, so it changes nothing for a caller that
  // doesn't ask for it.
  {
    const unitIds = new Set((state.plan.units ?? []).map((unit) => unit.id));
    const itemIds = new Set(Object.keys(state.items));
    const uncounted = [...unitIds].filter((id) => !itemIds.has(id));
    if (uncounted.length > 0) {
      runLogger?.event({
        phase: "close",
        kind: "error",
        obligation: "closing",
        note: `${uncounted.length} planned execution unit(s) have no corresponding item in state.items and would be left uncounted by every module's coverage join: ${uncounted.slice(0, 10).join(", ")}`,
      });
    }
  }

  // 1. Check whether closing action requires user confirmation (preview).
  // When not pre-authorized and action is confirmable, generate the file list +
  // commit message, attach them to closing_plan.closing_action_preview, and
  // return the updated state so the host can present the preview. The host sets
  // closing_plan.pre_authorized = true before the next next-step call.
  const resultPath = join(options.artifactsDir, CLOSING_RESULT_FILENAME);
  const saved = await readClosingRecord(options.artifactsDir);
  const prepared = saved && "prepared_local" in saved ? saved.prepared_local : undefined;
  const action = state.closing_plan.action;
  if (saved && "prepared_local" in saved && (!prepared || !matchesPreparation(state, options, prepared))) {
    throw new UnresolvedClosingActionError(resultPath);
  }
  const deliveryPreview = async (local: PreparedLocal): Promise<ClosingActionPreview | undefined> => {
    if (!await candidateMatches(options, local)) return;
    const delivery = await discoverDelivery(options, local);
    if (!delivery) return;
    const { action, files, commit_message, leftover_files } = local;
    return { action, files, commit_message, ...(leftover_files ? { leftover_files } : {}), delivery };
  };
  const preview = prepared ? await deliveryPreview(prepared) : await checkClosingPreview(state, options);
  const match = (current: ClosingActionPreview | undefined) =>
    options.finalizeClosing === true && !!current &&
    stableStringify(current) === stableStringify(state.closing_plan?.closing_action_preview);
  const withPreview = (current: ClosingActionPreview): RemediationState => ({
    ...state, closing_plan: {
      ...state.closing_plan!, closing_action_preview: current,
      ...(current.delivery ? { pre_authorized: false } : {}),
    },
  });
  if (preview && (!prepared || !match(preview))) {
    runLogger?.event({
      phase: "close",
      kind: "state",
      obligation: "closing",
      note: `Closing action '${state.closing_plan.action}' requires confirmation before proceeding — preview attached, awaiting pre_authorized.`,
    });
    return withPreview(preview);
  }

  // 2. Acceptance begins only after preview/host pauses. The floor owns its
  // failure: stop before the combined-suite triage branch can re-block items.
  const tagCandidate = action === "tag" ? await readGitObjectId(options.root, "HEAD") : undefined;
  const matchesTagCandidate = async () => {
    if (!tagCandidate || await readGitObjectId(options.root, "HEAD") !== tagCandidate) return false;
    const [tracked, staged] = await Promise.all([
      readGitPathList(options.root, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", tagCandidate]),
      readGitPathList(options.root, ["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-only", "-z", tagCandidate]),
    ]);
    return tracked.ok && !tracked.paths.length && staged.ok && !staged.paths.length &&
      await readGitObjectId(options.root, "HEAD") === tagCandidate;
  };
  if (action === "tag" && !await matchesTagCandidate()) {
    throw new RemediationPlanAuthorityError("A tag requires a committed candidate and no uncommitted source changes. Reverify the intended commit before tagging.");
  }
  // Capture the tested subject once. Plan/read-set authority alone does not
  // identify the working tree seen by a whole-repository suite.
  const createsCommit = action === "commit" || isDeliveryAction(action) && !prepared;
  const commitScope = createsCommit ? (await collectStagingFiles(
    options.root, resolveEditSurfaceManifest(state), toolDeliverablePaths(options),
  )).files : undefined;
  const liveSubject = await readCloseTestSubject(options.root, commitScope);
  const changedTestSubject = () => new RemediationPlanAuthorityError(action === "tag"
    ? "Tag withheld: the verified commit changed during close verification."
    : "Close withheld: the verification subject changed or could not be identified. Reverify the current candidate before closing.");
  if (!liveSubject) throw changedTestSubject();
  if (prepared && (liveSubject.head !== prepared.candidate ||
      liveSubject.tree !== await readCloseCommitTree(options.root, prepared.candidate))) {
    throw new RemediationPlanAuthorityError("Prepared delivery withheld: tests must run on the exact approved commit, not a different working tree.");
  }
  const requireCommitTree = async (files: string[]) => {
    if (await workingTreeTree(options.root, { onlyPaths: files }) !== tested.tree) {
      throw new RemediationPlanAuthorityError("Close withheld: the approved commit excludes content present during verification. Verify that commit's exact content before closing.");
    }
  };
  const projectedTree = commitScope
    ? await workingTreeTree(options.root, { onlyPaths: commitScope }) : liveSubject.tree;
  if (!projectedTree) throw changedTestSubject();
  // Prefer a clean copy when we know how to provision its dependencies.
  // Otherwise test in the operator's checkout, still binding the tracked
  // subject and any approved new files to the prospective commit.
  const lockInputs = action === "none" ? undefined : await readGitPathList(options.root,
    ["ls-tree", "--name-only", "-z", projectedTree, "--", "package.json", "package-lock.json", "npm-shrinkwrap.json"]);
  const copy = lockInputs?.ok && lockInputs.paths.includes("package.json") && lockInputs.paths.some(path => path !== "package.json")
    ? await createCloseTestProjection(options.root, liveSubject.head, projectedTree, cleanup) : undefined;
  const projection = copy && await provisionCloseTestDependencies(copy.root) ? copy : undefined;
  if (!projection && liveSubject.tree !== projectedTree) {
    throw new RemediationPlanAuthorityError("Close withheld: the live checkout contains tracked changes outside the approved commit. Verify the intended content in a checkout containing only that candidate.");
  }
  const testOptions = projection ? { ...options, root: projection.root } : options;
  const tested = projection?.subject ?? liveSubject;
  const requireLiveSubject = async () => {
    const after = await readCloseTestSubject(options.root, commitScope);
    if (!after || liveSubject.head !== after.head || liveSubject.tree !== after.tree) throw changedTestSubject();
  };
  const requireVerificationSubject = async () => {
    if (!projection) return requireLiveSubject();
    if (!await cleanCloseProjection(projection.root, tested.head)) throw changedTestSubject();
  };
  const requireTestSubject = async () => {
    await requireVerificationSubject();
    if (projection) await requireLiveSubject();
  };
  const runBoundCombined = async () => {
    await requireVerificationSubject();
    const result = await runCombinedTestSuite(state, testOptions);
    await requireVerificationSubject();
    return result;
  };
  if (action !== "none" && !projection) {
    console.log("Isolated dependencies unavailable; running close checks against the bound live checkout.");
  }
  await requireTestSubject();
  const acceptance = await runCloseAcceptance({
    state, options: testOptions, runLogger, assertOwnership: options.assertOwnership,
    runCombined: runBoundCombined, assertTestSubject: requireVerificationSubject,
  });
  await requireTestSubject();
  if (acceptance.gate && !acceptance.gate.passed) {
    console.warn("Blocking final acceptance failed; the closing action was withheld.");
    await options.assertOwnership();
    await options.onFinalGateRed?.(acceptance.gate);
    return state;
  }
  const combinedTest = acceptance.combinedTest ?? await runBoundCombined();
  if (!combinedTest.passed) {
    if (blockResolvedItemsOnCombinedFailure(state, combinedTest.output)) {
      console.log("Full test suite failed. Transitioning back to triage.");
      runLogger?.event({
        phase: "close",
        kind: "state",
        obligation: "closing",
        note: "Combined test suite failed — re-blocked resolved item(s), transitioning to triage.",
      });
      return { ...state, status: "triage" };
    }
    console.warn(
      "Combined test suite failed but no resolved items to re-block — completing with test failure recorded in report.",
    );
  }

  // 2b. Item C — mechanical re-verify of analyzer-born leads: re-run the same
  // analyzer per provenance-carrying resolved item and verify absence only when
  // scan coverage and scope/config remain comparable. Attribution is exact, so a
  // persisting lead re-blocks only ITS item (objective evidence to triage) —
  // never the whole resolved set the way a suite-level red must.
  const analyzerVerify = await verifyAnalyzerLeads({
    assertOwnership: options.assertOwnership,
    state,
    root: testOptions.root,
    ...(options.analyzerLeadVerifyOverrides
      ? { overrides: options.analyzerLeadVerifyOverrides }
      : {}),
  });
  await options.assertOwnership();
  if (analyzerVerify.ran) {
    const now = new Date().toISOString();
    for (const [findingId, verdict] of Object.entries(analyzerVerify.verdicts)) {
      state.source_verifications ??= {};
      const source = state.plan.findings.find(finding => finding.id === findingId)!;
      state.source_verifications[findingId] = bindSourceVerification(
        state.source_verifications[findingId],
        { review_revision_sha256: state.plan.review_revision_sha256, source_sha256: contentSha256(source) },
        {
          mechanical_verification: verdict,
          ...(analyzerVerify.obligations[findingId]
            ? { mechanical_obligation_verifications: analyzerVerify.obligations[findingId] }
            : {}),
        },
      );
      if (verdict.status === "lead_persists" || analyzerVerify.unverified.includes(findingId)) {
        const blockedObligations = (analyzerVerify.obligations[findingId] ?? [])
          .filter(row => row.status !== "verified_mechanically")
          .map(row => `${row.source_finding_id}/${row.obligation_id}: ${row.reason ?? row.status}`);
        const details = blockedObligations.length ? ` (${blockedObligations.join("; ")})` : "";
        for (const unit of state.plan.units.filter(unit => unit.source_finding_ids.includes(findingId))) {
          const item = state.items[unit.id];
          if (!item || !isVerifiedCompleteStatus(item.status)) continue;
          item.status = "blocked";
          item.completed_at = now;
          item.failure_reason = verdict.status === "lead_persists"
            ? `Mechanical re-verify: analyzer '${verdict.analyzer_id}' still reports source ${findingId}${details}. Rework the linked execution unit.`
            : `Mechanical re-verify: required analyzer evidence for source ${findingId} is unavailable: ${verdict.reason ?? "reason not reported"}${details}. Restore the original comparable analyzer configuration and scope. If the audit did not capture a comparison receipt, reopen the source review and record an independently checkable assertion before closing.`;
        }
      }
    }
    if (analyzerVerify.persisting.length > 0 || analyzerVerify.unverified.length > 0) {
      console.log(
        `Analyzer lead re-verify: ${analyzerVerify.persisting.length} lead(s) persist ` +
        `(${analyzerVerify.persisting.join(", ")}); ${analyzerVerify.unverified.length} with unavailable required evidence. Transitioning back to triage.`,
      );
      runLogger?.event({
        phase: "close",
        kind: "state",
        obligation: "closing",
        note: `Mechanical re-verify: ${analyzerVerify.persisting.length} analyzer lead(s) persist (${analyzerVerify.persisting.join(", ")}) — transitioning to triage.`,
      });
      return { ...state, status: "triage" };
    }
  }

  // 2c. CDC-25/CDC-26 — the read-at-HEAD evidence leg: the PRODUCER for the two
  // evidence-bearing terminal dispositions (`verified_already_fixed` /
  // `refuted`), which were otherwise reachable only through a hand-transcribed
  //
  // THE AUDIT'S COMMIT is `state.plan.audit_read` — the findings contract's
  // `audit_read`, stamped by the tool at plan application. It is read from
  // state, never passed in, so no caller can substitute a remediation-side
  // commit (a span absent at the remediation's own baseline can be a fix made
  // since the audit, not a misquote). With none recorded the leg withholds every
  // candidate and records nothing. An item whose finding carries too little evidence to
  // decide keeps the disposition it already had — the leg withholds and says
  // why, it never guesses. No qualifying item is a no-op.
  const headEvidence = await verifyHeadEvidenceAgainstFindings({
    state,
    root: options.root,
    ...(options.headEvidenceOverrides
      ? { overrides: options.headEvidenceOverrides }
      : {}),
  });
  await options.assertOwnership();
  reportHeadEvidence(headEvidence, runLogger);

  // 3. Run end-to-end tests on the fully merged post-remediation state. Mirrors
  // the combined-test-failure branch's own guard above: a failure transitions
  // to triage ONLY when something was actually re-blocked for triage to act
  // on, never unconditionally (a failure with zero verified-complete items has
  // nothing to re-block, so an unconditional triage transition would enter a
  // state with no newly-blocked item to drive it forward).
  await requireVerificationSubject();
  const e2eResult = await runE2eTests(state, testOptions);
  await requireVerificationSubject();
  if (!e2eResult.passed) {
    if (blockResolvedItemsOnCombinedFailure(state, e2eResult.output, "End-to-end tests")) {
      console.log("End-to-end tests failed. Transitioning back to triage.");
      runLogger?.event({
        phase: "close",
        kind: "state",
        obligation: "closing",
        note: "End-to-end tests failed — re-blocked resolved item(s), transitioning to triage.",
      });
      return { ...state, status: "triage" };
    }
    console.warn(
      "End-to-end tests failed but no resolved items to re-block — completing with e2e failure recorded in report.",
    );
  }

  // 3b. The LANDING GATES, on the now-fully-merged tree. `targeted_commands` is
  // module-scoped, so three landings reddened CI after green per-item runs on
  // gates no per-item command covers (a tree-wide path-guard suite, a
  // case-sensitivity assertion, an import cycle `check:depgraph` refuses). This
  // leg runs each discovered gate ONCE, here, where the merged-tree fact it
  // states actually exists — see `closeVerifyLandingGates.ts` for why it is not
  // folded into the per-item required tests.
  //
  // A red gate does NOT re-block items the way a red suite does: the gates are
  // tree-wide, so a failure is attributable to no single item, and guessing one
  // would send a worker to fix another item's fault. It folds into `fullyGreen`
  // below instead, which is what keeps the artifacts dir — the same treatment a
  // red `combinedTest` gets when it has no items to re-block.
  const landingGates = await verifyLandingGates({
    assertOwnership: options.assertOwnership,
    root: testOptions.root,
    timeoutMs: CLOSING_CHILD_DEADLINE_MS,
    ...(!analyzerVerify.ran && !options.analyzerLeadVerifyOverrides && !options.headEvidenceOverrides &&
      !state.plan.e2e_command && acceptance.recheckNativeGuard
      ? { recheckNativeGuard: acceptance.recheckNativeGuard } : {}),
    ...(options.landingGateVerifyOverrides
      ? { overrides: options.landingGateVerifyOverrides }
      : {}),
  });
  if (landingGates.commands.length === 0) {
    console.log("No landing gates declared by this repository's package.json scripts.");
  } else {
    for (const gate of landingGates.gates) {
      console.log(
        `Advisory landing gate ${gate.command}: ${gate.passed ? "passed" : "FAILED"}${gate.reused_from ? ` (reused ${gate.reused_from})` : ""}`,
      );
      if (!gate.passed) {
        runLogger?.event({
          phase: "close",
          kind: "error",
          obligation: "closing",
          note: `Advisory landing gate failed: ${gate.command}${gate.refuses ? ` (${gate.refuses})` : ""}. ${LANDING_GATE_EFFECT}`,
        });
      }
    }
  }

  // A report-only close can disclose a red suite, but never use it to authorize
  // a closing command, even when no implementation item could be put in triage.
  const suitesPassed = combinedTest.passed && e2eResult.passed;
  const floorPassed = acceptance.gate?.results.some(test => test.passed && test.ran !== false) ?? false;
  const verificationObserved = hasPassingCloseVerification(combinedTest, e2eResult, floorPassed);

  // Verification may await arbitrary repository commands. Revalidate the same
  // current authority immediately before the consequential closing boundary.
  // Once the authorized action runs, its real outcome is persisted and reported;
  // expected publish/version effects do not retroactively revoke that operation.
  const contractReviews = await readContractReviewOutcomes(options.artifactsDir);
  await assertClosingPlanAuthority(state, options);

  // 4. Record intent before each spawn and the returned receipt before the
  // next spawn. Replacing this record with the final report receipt is the
  // only successful exit; process interruption cannot implicitly replay it.
  await requireTestSubject();
  const tagAbsent = action === "tag" && (await runTrackedCommand(
    options.root, "git", ["show-ref", "--verify", "--quiet", AUTO_REMEDIATION_TAG_REF],
  )).exit_code === 1;
  const tagTarget = tagAbsent && suitesPassed && verificationObserved &&
      await matchesTagCandidate() ? tagCandidate : undefined;
  if (action === "tag" && suitesPassed && verificationObserved && !tagTarget) {
    throw new RemediationPlanAuthorityError("Tag withheld: the verified commit changed or the tag already exists. Reverify the intended candidate before tagging.");
  }
  const intent = {
    root: options.root,
    plan_id: state.plan.plan_id,
    started_at: state.started_at,
    review_revision_sha256: state.plan.review_revision_sha256,
    action: state.closing_plan.action,
  };
  let context: CloseReportContext | undefined;
  let mismatchedCommit: ClosingResult | undefined;
  const reportInputs = { combinedTest, e2eResult, floorPassed, landingGates, contractReviews, testSubject: tested };
  const recordOutcome = async (closingResult: ClosingResult) => {
    const reportContext: CloseReportContext = { ...reportInputs, endedAt: new Date().toISOString() };
    await options.assertOwnership!();
    await writePendingCloseReport(resultPath, closingResult, state, reportContext);
    return reportContext;
  };
  let preparation: LocalPreparation | undefined;
  let preparedCandidate: string | undefined;
  let delivery: ClosingDeliveryTarget | undefined;
  const record = async (receipts: ClosingCommandResult[], inFlight: string[] | null, terminal?: ClosingResult) => {
    if (inFlight !== null && !receipts.some(receipt => receipt.command[0] === "git" &&
        (receipt.command.includes("push") || receipt.command.includes("commit")))) await requireTestSubject();
    if (inFlight?.[0] === "git" && inFlight.includes("commit") && commitScope?.length) await requireCommitTree(commitScope);
    if (terminal && (!isDeliveryAction(action) || delivery)) {
      if (action === "commit" && terminal.status === "success" && receipts.some(receipt => receipt.command[0] === "git" && receipt.command.includes("commit"))) {
        const actual = await readGitObjectId(options.root, "HEAD");
        if (!actual || await readCloseCommitTree(options.root, actual) !== tested.tree) {
          mismatchedCommit = { ...terminal, status: "failed",
            nondelivery_reason: "The local commit was created, but its tree does not match the tested subject. Reverify before delivery." };
        }
      }
      context = await recordOutcome(mismatchedCommit ?? terminal);
    } else {
      if (preparation && terminal?.status === "success" && !delivery) {
        // Seal the committed object with the successful command receipt. A
        // subsequent HEAD must not stand in for the object that was prepared.
        preparedCandidate = await readGitObjectId(options.root, "HEAD", closingRunner(options));
      }
      const inProgress = { ...intent, receipts, in_flight: inFlight,
        verified_state: state, report_inputs: reportInputs,
        ...(tagTarget ? { tag_target: tagTarget } : {}),
        ...(preparation ? { preparation } : {}),
        ...(preparedCandidate ? { prepared_candidate: preparedCandidate } : {}),
        ...(delivery ? { delivery } : {}),
      };
      const receiptSha256 = contentSha256(inProgress);
      await options.assertOwnership!();
      await writeJsonFile(resultPath, { in_progress: { ...inProgress, sha256: receiptSha256 } });
      if (inFlight !== null && receipts.at(-1)?.exit_code === null) {
        throw new UnresolvedClosingActionError(resultPath, intent.action === "tag" ? undefined : {
          path: join(options.artifactsDir, CLOSING_RECONCILIATION_FILENAME), receiptSha256,
        });
      }
    }
  };
  const publishOutputs = action === "publish" && projection && suitesPassed && verificationObserved
    ? await readGitPathList(projection.root, ["ls-files", "--others", "--exclude-standard", "-z"])
    : undefined;
  let closingResult: ClosingResult;
  if (action !== "none" && !suitesPassed) {
    closingResult = { contract_version: "remediate-code-closing-result/v1alpha1", action,
      status: "failed", commands: [], nondelivery_reason: "Closing action withheld: a required combined or end-to-end suite did not pass." };
  } else if (action !== "none" && !verificationObserved) {
    closingResult = { contract_version: "remediate-code-closing-result/v1alpha1", action,
      status: "failed", commands: [], nondelivery_reason: "Closing action withheld: no applicable verification check ran and passed." };
  } else if (action === "publish" && !projection) {
    // Live verification can use an existing installation, but npm publication
    // must not pick up untracked contents of the operator's checkout.
    closingResult = { contract_version: "remediate-code-closing-result/v1alpha1", action,
      status: "failed", commands: [], nondelivery_reason: "Publication withheld: the isolated checkout could not be provisioned. Provision it and reverify before publishing." };
  } else if (action === "publish" && (!publishOutputs?.ok || publishOutputs.paths.length)) {
    closingResult = { contract_version: "remediate-code-closing-result/v1alpha1", action,
      status: "failed", commands: [], nondelivery_reason: "Publication withheld: the isolated checkout has untracked output or its contents could not be checked." };
  } else if (!isDeliveryAction(action)) {
    if (action !== "none") console.log(`Executing closing action: ${action}`);
    const actionOptions = action === "publish" ? testOptions : options;
    closingResult = await executeClosingAction(state, actionOptions, record, undefined, tagTarget, commitScope);
  } else if (prepared) {
    // The floor and advisory checks may have executed arbitrary local commands.
    // Re-derive the exact approval and live parent, then recheck raw ancestry
    // and scope last. The lease protects the remote ref at update time itself.
    const current = preview && matchesPreparation(state, options, prepared) && await deliveryPreview(prepared);
    if (current && !match(current)) return withPreview(current);
    if (!current || !current.delivery || !await candidateMatches(options, prepared)) {
      closingResult = deliveryFailure(action, prepared.receipts,
        "Nothing was delivered: the prepared commit, same-repository destination or expected old branch tip could not be corroborated.");
    } else {
      delivery = current.delivery;
      closingResult = await executeDelivery(options, action, delivery, prepared, record);
    }
  } else {
    const { files, leftover } = await collectStagingFiles(
      options.root, resolveEditSurfaceManifest(state), toolDeliverablePaths(options),
    );
    if (files.length && state.closing_plan.pre_authorized !== true) {
      const refreshed = await checkClosingPreview(state, options);
      if (refreshed) return withPreview(refreshed);
      if (stableStringify(files) !== stableStringify(state.closing_plan.closing_action_preview?.files)) {
        throw new Error("Closing preparation scope changed during verification; no files were staged.");
      }
    }
    const parent = files.length ? await readGitObjectId(options.root, "HEAD", closingRunner(options)) : undefined;
    if (!files.length || !parent || !state.started_at || !state.plan.review_revision_sha256) {
      closingResult = deliveryFailure(action, [],
        "Nothing was delivered: there was no attributable local preparation in this run. Existing commits were not sent.");
    } else {
      const commit_message = state.closing_plan.closing_action_preview?.commit_message ?? generateCommitMessage(state);
      preparation = { parent, files, commit_message, ...(leftover.length ? { leftover_files: leftover } : {}) };
      const local = await executeClosingAction(state, options, record, preparation, undefined, commitScope);
      const candidate = local.status === "success" ? preparedCandidate : undefined;
      const body = { ...intent, ...preparation, started_at: state.started_at,
        review_revision_sha256: state.plan.review_revision_sha256, action,
        candidate: candidate ?? "", receipts: local.commands };
      const checkpoint = { ...body, sha256: contentSha256(body) };
      if (candidate && matchesPreparation(state, options, checkpoint) && await candidateMatches(options, checkpoint)) {
        await options.assertOwnership();
        await writeJsonFile(resultPath, { prepared_local: checkpoint });
        const next = await deliveryPreview(checkpoint);
        if (next) return withPreview(next);
        closingResult = deliveryFailure(action, local.commands,
          "The local commit was prepared, but nothing was delivered: no supported same-repository branch matches its exact parent.");
      } else {
        closingResult = deliveryFailure(action, local.commands, "Nothing was delivered: local commit preparation was not verified.");
      }
    }
  }
  closingResult = mismatchedCommit ?? closingResult;
  context ??= await recordOutcome(closingResult);
  return reportRecordedClose(state, options, closingResult, context, runLogger, false);
}

// sites-pinned: none - Test-suite reduction removed the bound test.
const CLOSING_RESULT_FILENAME = "remediation-closing-result.json";
const CLOSING_RECONCILIATION_FILENAME = "closing_reconciliation.json";

interface ClosingReconciliation {
  receipt_sha256: string;
  disposition: "observed" | "abandoned";
  note: string;
  interrupted_command: string[] | null;
}

interface CloseReportContext {
  testSubject?: CloseTestSubject;
  endedAt: string;
  combinedTest: CombinedTestResult;
  e2eResult: E2eTestResult;
  /** Observed green floor command; missing in older receipts. */
  floorPassed?: boolean;
  landingGates: LandingGateVerifyOutcome;
  contractReviews: ContractReviewOutcome[];
}

interface RecordedClosingResult extends ClosingResult {
  pending_report?: { verified_state: RemediationState; context: CloseReportContext; sha256: string };
}

/** One atomic write before any ledger or report IO. */
function writePendingCloseReport(
  path: string,
  closingResult: ClosingResult,
  state: RemediationState,
  context: CloseReportContext,
): Promise<void> {
  return writeJsonFile(path, {
    ...closingResult,
    pending_report: { verified_state: state, context, sha256: contentSha256([closingResult, state, context]) },
  } satisfies RecordedClosingResult);
}

/** A prior close started, but no final action receipt proves its outcome. */
export class UnresolvedClosingActionError extends Error {
  constructor(
    readonly receiptPath: string,
    readonly reconciliation?: { path: string; receiptSha256: string; problem?: string },
  ) {
    super(
      "Closing action outcome is unresolved. No closing command was repeated. " +
      "Inspect the recorded command receipts and verify the actual local or destination state before further closing work.",
    );
  }
}

interface ClosingIntent {
  root: string;
  action: ClosingAction;
  plan_id: string;
  review_revision_sha256?: string;
  started_at?: string;
  in_flight: string[] | null;
  receipts: ClosingCommandResult[];
  sha256: string;
  tag_target?: string;
  preparation?: LocalPreparation;
  prepared_candidate?: string;
  delivery?: ClosingDeliveryTarget;
  verified_state?: RemediationState;
  report_inputs?: Omit<CloseReportContext, "endedAt">;
}

async function readClosingRecord(artifactsDir: string) {
  return readOptionalJsonFile<RecordedClosingResult | { in_progress: ClosingIntent } | { prepared_local: PreparedLocal }>(
    join(artifactsDir, CLOSING_RESULT_FILENAME),
  );
}

type DeliveryAction = "push" | "open-pr";
function isDeliveryAction(action: ClosingAction | undefined): action is DeliveryAction {
  return action === "push" || action === "open-pr";
}

interface LocalPreparation {
  parent: string;
  files: string[];
  commit_message: string;
  leftover_files?: string[];
}
interface PreparedLocal extends LocalPreparation {
  root: string;
  plan_id: string;
  started_at: string;
  review_revision_sha256: string;
  action: DeliveryAction;
  candidate: string;
  receipts: ClosingCommandResult[];
  sha256: string;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EXACT_BRANCH = /^refs\/heads\/[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const HTTPS_REPOSITORY = /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
function validBranch(ref: string): boolean {
  return EXACT_BRANCH.test(ref) && !ref.endsWith(".") && !ref.includes("..") &&
    ref.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function validAddress(address: string): boolean {
  return HTTPS_REPOSITORY.test(address) && address.slice("https://".length).split("/").every(part =>
    part !== "." && part !== "..");
}

function githubRepository(address: string): string | undefined {
  return /^https:\/\/github[.]com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)$/.exec(address)?.[1]?.replace(/\.git$/, "");
}

function validDeliveryTarget(target: ClosingDeliveryTarget, isPr: boolean): boolean {
  const { candidate, parent, remote, address, ref, preparation_sha256, pr } = target;
  return SHA.test(candidate) && SHA.test(parent) && candidate.length === parent.length && candidate !== parent &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote) && validAddress(address) && validBranch(ref) &&
    /^[0-9a-f]{64}$/.test(preparation_sha256) &&
    (isPr ? !!pr && githubRepository(address) === pr.repository &&
      ref === `refs/heads/${pr.head}` && validBranch(`refs/heads/${pr.base}`) && pr.head !== pr.base : !pr);
}

function isSuccessFor(receipt: ClosingCommandResult | undefined, argv: string[]): boolean {
  return receipt?.exit_code === 0 && stableStringify(receipt.command) === stableStringify(argv);
}

const HTTPS_GIT = ["git", "--no-replace-objects", "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always"];
function pushCommand(target: ClosingDeliveryTarget): string[] {
  return [...HTTPS_GIT, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
    `--force-with-lease=${target.ref}:${target.parent}`, "--", target.address, `${target.candidate}:${target.ref}`];
}
function headCommand(target: Pick<ClosingDeliveryTarget, "address" | "ref">): string[] {
  return [...HTTPS_GIT, "ls-remote", "--exit-code", "--refs", "--", target.address, target.ref];
}
function prCommand(target: ClosingDeliveryTarget): string[] {
  const pr = target.pr!;
  return ["gh", "pr", "create", "--repo", `github.com/${pr.repository}`, "--head", pr.head, "--base", pr.base, "--fill"];
}
function hasHeadReceipt(receipt: ClosingCommandResult | undefined, target: ClosingDeliveryTarget, oid: string): boolean {
  return isSuccessFor(receipt, headCommand(target)) && receipt?.stdout === `${oid}\t${target.ref}`;
}
function hasPushReceipt(receipt: ClosingCommandResult | undefined, target: ClosingDeliveryTarget): boolean {
  // An '=' porcelain record is a no-op, not a successful leased update. Some
  // versions bypass a lease when the ref already equals the requested OID.
  const lines = typeof receipt?.stdout === "string" ? receipt.stdout.split(/\r?\n/) : [];
  const destinations = lines.filter(line => line.startsWith("To "));
  const refs = lines.filter(line => line.includes("\t"));
  return isSuccessFor(receipt, pushCommand(target)) && destinations.length === 1 &&
    destinations[0] === `To ${target.address}` && refs.length === 1 &&
    refs[0]!.startsWith(` \t${target.candidate}:${target.ref}\t`);
}
function createdPrNumber(receipt: ClosingCommandResult | undefined, target: ClosingDeliveryTarget): string | undefined {
  const link = /^https:\/\/github[.]com\/(.+)\/pull\/([1-9][0-9]*)$/.exec(receipt?.stdout ?? "");
  if (isSuccessFor(receipt, prCommand(target)) &&
      link?.[1]?.toLowerCase() === target.pr!.repository.toLowerCase()) return link?.[2];
}
function verifyPrCommand(target: ClosingDeliveryTarget, number: string): string[] {
  return ["gh", "api", "--hostname", "github.com", `repos/${target.pr!.repository}/pulls/${number}`, "--jq",
    "[.head.repo.full_name,.head.ref,.head.sha,.base.repo.full_name,.base.ref] | @tsv"];
}
function hasVerifiedPrReceipt(
  creation: ClosingCommandResult | undefined, verification: ClosingCommandResult | undefined, target: ClosingDeliveryTarget,
): boolean {
  const number = createdPrNumber(creation, target);
  const pr = target.pr!;
  if (!number || !isSuccessFor(verification, verifyPrCommand(target, number)) || typeof verification?.stdout !== "string") return false;
  const [headRepo, head, sha, baseRepo, base, extra] = verification.stdout.split("\t");
  return headRepo?.toLowerCase() === pr.repository.toLowerCase() && head === pr.head && sha === target.candidate &&
    baseRepo?.toLowerCase() === pr.repository.toLowerCase() && base === pr.base && extra === undefined;
}

async function closeCommand(options: ClosingOptions, argv: string[]): Promise<ClosingCommandResult> {
  await options.assertOwnership?.();
  const receipt = await closingRunner(options)(options.root, argv[0]!, argv.slice(1));
  if (stableStringify(receipt.command) !== stableStringify(argv)) {
    throw new Error("Closing runner did not return a receipt for the dispatched command.");
  }
  return receipt;
}

type CloseTestSubject = { head: string; tree: string };

async function readCloseTestSubject(root: string, includePaths?: readonly string[]): Promise<CloseTestSubject | undefined> {
  const head = await readGitObjectId(root, "HEAD");
  const tree = head && await workingTreeTree(root, { trackedOnly: true, ...(includePaths ? { includePaths } : {}) });
  return head && tree && await readGitObjectId(root, "HEAD") === head ? { head, tree } : undefined;
}

async function cleanCloseProjection(root: string, head: string): Promise<boolean> {
  // HEAD pins the projected tree. Test-generated untracked files are not
  // changes to that tree, but staged or unstaged tracked mutations are.
  const status = await readGitPathList(root, [
    "status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=none",
  ]);
  return status.ok && status.paths.length === 0 && await readGitObjectId(root, "HEAD") === head;
}

/** Give required tests only those source bytes the authorized scoped commit can deliver. */
async function createCloseTestProjection(
  root: string, parent: string, tree: string, cleanup: Array<() => Promise<void>>,
): Promise<{ root: string; subject: CloseTestSubject }> {
  const lease = await mkdtemp(join(tmpdir(), "audit-close-projection-"));
  const checkout = join(lease, "tree");
  let attempted = false;
  cleanup.push(async () => {
    try {
      if (attempted) {
        // Even a failed add can register and lock this exact checkout. Never
        // prune unrelated worktrees, and don't remove a still-registered path.
        const remove = () => runTrackedCommand(root, "git", ["worktree", "remove", "--force", "--force", checkout]);
        const first = await remove();
        if (!isSuccess(first)) {
          const worktrees = await runTrackedAsync(["git", "worktree", "list", "--porcelain", "-z"],
            { cwd: root, windowsHide: true, timeout: CLOSING_CHILD_DEADLINE_MS });
          const registered = worktrees.stdout.split("\0").some(line =>
            line.startsWith("worktree ") && relative(checkout, line.slice(9)) === "");
          if (worktrees.error || worktrees.status !== 0 || registered && !isSuccess(await remove())) {
            console.warn("Could not remove the isolated verification checkout:", checkout, first.stderr ?? "");
            return;
          }
        }
      }
      // Recursive: a failed `worktree add` can leave a partial checkout in the lease.
      await rm(lease, { recursive: true, force: true, maxRetries: 3 });
    } catch { console.warn("Could not remove the isolated verification directory:", lease); }
  });
  let head = parent;
  if (await readCloseCommitTree(root, parent) !== tree) {
    const commit = await runTrackedCommand(root, "git", ["-c", "user.name=Audit Tools verification",
      "-c", "user.email=audit-tools-verification@invalid", "commit-tree", tree, "-p", parent, "-m", "Verify projected close tree"]);
    if (commit.exit_code !== 0 || !commit.stdout || !SHA.test(commit.stdout)) {
      throw new RemediationPlanAuthorityError("Close withheld: could not pin the projected commit for verification.");
    }
    head = commit.stdout;
  }
  attempted = true;
  const added = await runTrackedCommand(root, "git", ["-c", "core.hooksPath=" + join(lease, "no-hooks"),
    "worktree", "add", "--detach", checkout, head]);
  if (added.exit_code !== 0) {
    throw new RemediationPlanAuthorityError("Close withheld: could not materialize the projected commit for verification.");
  }
  if (!await cleanCloseProjection(checkout, head)) {
    throw new RemediationPlanAuthorityError("Close withheld: the isolated checkout did not match the projected commit.");
  }
  return { root: checkout, subject: { head, tree } };
}

/** Do not copy a live installation, ignored source, or host environment files into the projection. */
async function provisionCloseTestDependencies(root: string): Promise<boolean> {
  const manifest = join(root, "package.json");
  if (!existsSync(manifest) || !(existsSync(join(root, "package-lock.json")) ||
      existsSync(join(root, "npm-shrinkwrap.json")))) return false;
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    data = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  if (typeof data.packageManager === "string" && !data.packageManager.startsWith("npm@")) return false;
  if (existsSync(join(root, "node_modules"))) return true;
  if (!["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "workspaces"].some(field =>
    data[field] && typeof data[field] === "object" && Object.keys(data[field]).length > 0)) return true;
  const result = await runTrackedCommand(root, "npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]);
  return isSuccess(result);
}

async function readCloseCommitTree(root: string, commit: string): Promise<string | undefined> {
  const result = await runTrackedCommand(root, "git", ["--no-replace-objects", "rev-parse", "--verify", commit + "^{tree}"]);
  return result.exit_code === 0 && result.stdout && SHA.test(result.stdout) ? result.stdout : undefined;
}
async function candidateMatches(options: ClosingOptions, prepared: LocalPreparation & { candidate: string }): Promise<boolean> {
  const { parent, candidate, files } = prepared;
  if (!SHA.test(candidate) || !SHA.test(parent) || parent === candidate ||
      await readGitObjectId(options.root, "HEAD", closingRunner(options)) !== candidate) return false;
  // Read the actual commit headers, not revision ancestry (which Git replace
  // refs and grafts can modify). The lease permits only this proved fast-forward.
  const commit = await closeCommand(options, ["git", "--no-replace-objects", "cat-file", "commit", candidate]);
  if (!isSuccess(commit) ||
      stableStringify(commit.stdout?.split("\n").filter(line => line.startsWith("parent "))) !==
      stableStringify([`parent ${parent}`])) return false;
  const changed = await readGitPathList(options.root, [
    "--no-replace-objects", "diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", parent, candidate,
  ], { timeout: CLOSING_CHILD_DEADLINE_MS, windowsHide: true });
  return changed.ok && files.length > 0 &&
    stableStringify([...changed.paths].sort()) === stableStringify(files);
}

async function discoverDelivery(options: ClosingOptions, prepared: PreparedLocal): Promise<ClosingDeliveryTarget | undefined> {
  const read = (args: string[]) => closeCommand(options, args);
  const branch = await read(["git", "symbolic-ref", "--quiet", "HEAD"]);
  if (!isSuccess(branch) || !branch.stdout || !validBranch(branch.stdout)) return;
  const upstream = await read(["git", "for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)", "--", branch.stdout]);
  const [remote, ref, extra] = (upstream.stdout ?? "").split("\t");
  if (!isSuccess(upstream) || !remote || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote) ||
      !ref || !validBranch(ref) || extra !== undefined) return;
  // Refuse effective address indirection (alternate URLs, rewrites, helpers,
  // redirects). Local Git configuration must remain stable while the action
  // runs; the remediation lock is not a global Git-config lock. Only the
  // remote branch tip itself has an atomic update-time precondition.
  const rewrite = await read(["git", "config", "--get-regexp", "^(url\\..*\\.(insteadof|pushinsteadof)$|remote\\.https://|http\\..*\\.followredirects$)"]);
  if (rewrite.exit_code !== 1 || rewrite.stdout || rewrite.stderr) return;
  const config = async (key: string, allowed: (value: string) => boolean, requireValue = false) => {
    const result = await read(["git", "config", "--get-all", key]);
    if (result.stderr) return false;
    return (!requireValue && result.exit_code === 1 && !result.stdout) ||
      (result.exit_code === 0 && result.stdout !== undefined && allowed(result.stdout));
  };
  const localBranch = branch.stdout.slice(11);
  // The explicit lane must agree with ordinary Git's configured route. Refuse
  // an absent/ambiguous upstream, a different push remote, multiple refspecs,
  // push.default=nothing (etc.), or mirror mode instead of overriding it.
  if (!await config(`branch.${localBranch}.remote`, value => value === remote, true) ||
      !await config(`branch.${localBranch}.merge`, value => value === ref, true) ||
      !await config(`branch.${localBranch}.pushRemote`, value => value === remote) ||
      !await config("remote.pushDefault", value => value === remote) ||
      !await config("push.default", value => value === "simple" || value === "upstream" || value === "current") ||
      !await config(`remote.${remote}.push`, () => false) ||
      !await config(`remote.${remote}.vcs`, () => false) ||
      !await config(`remote.${remote}.receivepack`, () => false) ||
      !await config(`remote.${remote}.mirror`, value => value === "false") ||
      branch.stdout !== ref) return;
  const fetch = await read(["git", "remote", "get-url", "--all", remote]);
  const push = await read(["git", "remote", "get-url", "--push", "--all", remote]);
  const address = push.stdout;
  if (!isSuccess(fetch) || !isSuccess(push) || !address || fetch.stdout !== address || !validAddress(address)) return;
  const target: ClosingDeliveryTarget = {
    candidate: prepared.candidate, parent: prepared.parent, preparation_sha256: prepared.sha256, remote, address, ref,
  };
  if (prepared.action === "open-pr") {
    const repository = githubRepository(address);
    if (!repository) return;
    const defaultRef = await read([...HTTPS_GIT, "ls-remote", "--exit-code", "--symref", "--", address, "HEAD"]);
    const [symbolic, head] = defaultRef.stdout?.split(/\r?\n/) ?? [];
    const base = /^ref: (refs\/heads\/.+)\tHEAD$/.exec(symbolic ?? "")?.[1];
    if (!isSuccess(defaultRef) || !base || !validBranch(base) || !head?.endsWith("\tHEAD") || !SHA.test(head.slice(0, -5))) return;
    target.pr = { repository, head: ref.slice(11), base: base.slice(11) };
  }
  if (!validDeliveryTarget(target, prepared.action === "open-pr")) return;
  if (!hasHeadReceipt(await read(headCommand(target)), target, prepared.parent)) return;
  return target;
}

function deliveryFailure(action: DeliveryAction, commands: ClosingCommandResult[], nondelivery_reason: string,
  delivery?: ClosingDeliveryTarget): ClosingResult {
  return { contract_version: "remediate-code-closing-result/v1alpha1", action, status: "failed",
    commands, nondelivery_reason, ...(delivery ? { delivery } : {}) };
}

async function executeDelivery(
  options: ClosingOptions, action: DeliveryAction, delivery: ClosingDeliveryTarget, local: PreparedLocal,
  record: (receipts: ClosingCommandResult[], inFlight: string[] | null, terminal?: ClosingResult) => Promise<void>,
): Promise<ClosingResult> {
  const commands = [...local.receipts];
  const mutate = async (argv: string[]) => {
    await record(commands, argv);
    const receipt = await closeCommand(options, argv);
    commands.push(receipt);
    if (receipt.exit_code === null) await record(commands, argv); // throws; outcome unknown
    return receipt;
  };
  const result: ClosingResult = {
    contract_version: "remediate-code-closing-result/v1alpha1", action, status: "success",
    delivery, commands, ...(local.leftover_files ? { leftover_files: local.leftover_files } : {}),
  };
  const finish = async (reason?: string) => {
    const outcome = reason ? { ...result, status: "failed" as const, nondelivery_reason: reason } : result;
    await record(commands, null, outcome);
    return outcome;
  };
  const pushed = await mutate(pushCommand(delivery));
  if (!hasPushReceipt(pushed, delivery)) {
    return finish("Delivery was not confirmed: there is no receipt for the exact conditional branch update.");
  }
  if (action === "open-pr") {
    // Journal the successful push before another command can fail or stop.
    await record(commands, null);
    const head = await closeCommand(options, headCommand(delivery));
    commands.push(head);
    if (!hasHeadReceipt(head, delivery, delivery.candidate)) {
      return finish("The branch update succeeded, but no PR was created: the approved remote head could not be corroborated.");
    }
    const pr = await mutate(prCommand(delivery));
    const number = createdPrNumber(pr, delivery);
    if (!number) {
      return finish("The branch update succeeded, but creation of the approved pull request was not confirmed.");
    }
    await record(commands, null);
    const verification = await closeCommand(options, verifyPrCommand(delivery, number));
    commands.push(verification);
    if (!hasVerifiedPrReceipt(pr, verification, delivery)) {
      return finish("The branch update succeeded and the PR command returned a link, but the PR's repository, base, head and candidate could not all be verified.");
    }
  }
  return finish();
}

export async function hasPreparedClosingRecord(artifactsDir: string): Promise<boolean> {
  const saved = await readClosingRecord(artifactsDir);
  return !!saved && "prepared_local" in saved;
}

function matchesPreparation(state: RemediationState, options: ClosingOptions, prepared: PreparedLocal): boolean {
  if (!prepared || typeof prepared !== "object" || !Array.isArray(prepared.receipts) ||
      !Array.isArray(prepared.files) || !prepared.files.every(file => typeof file === "string")) return false;
  const { sha256, ...body } = prepared;
  const manifest = new Set([...resolveEditSurfaceManifest(state), ...toolDeliverablePaths(options)].map(normalizeRepoPath));
  const commit = ["git", "commit", "-m", prepared.commit_message];
  const ordinaryCommit = ["git", "--literal-pathspecs", ...commit.slice(1), "--", ...prepared.files];
  return sha256 === contentSha256(body) && state.status === "closing" &&
    prepared.root === options.root && prepared.action === state.closing_plan?.action &&
    prepared.plan_id === state.plan?.plan_id && prepared.started_at === state.started_at &&
    prepared.review_revision_sha256 === state.plan?.review_revision_sha256 &&
    prepared.files.every(file => manifest.has(normalizeRepoPath(file))) &&
    prepared.receipts.length > 1 && prepared.receipts.every(receipt => receipt && isSuccess(receipt)) &&
    (isSuccessFor(prepared.receipts.at(-1), ordinaryCommit) ||
      (new Set(prepared.files.map(normalizeRepoPath)).size < prepared.files.length &&
        isSuccessFor(prepared.receipts.at(-1), commit)));
}

async function readGitObjectId(root: string, ref: string, run = runTrackedCommand): Promise<string | undefined> {
  const read = await run(root, "git", ["rev-parse", "--verify", ref]);
  return read.exit_code === 0 && read.stdout && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(read.stdout)
    ? read.stdout : undefined;
}


/** Check before next-step changes lifecycle, plan, or source for this directory. */
export async function assertNoUnresolvedClosingAction(artifactsDir: string): Promise<void> {
  const saved = await readClosingRecord(artifactsDir);
  if (saved && "in_progress" in saved) throw new UnresolvedClosingActionError(join(artifactsDir, CLOSING_RESULT_FILENAME));
}

function matchesClosingIntent(state: RemediationState, options: OrchestratorOptions, intent: ClosingIntent): boolean {
  const { sha256, ...body } = intent;
  return sha256 === contentSha256(body) && state.status === "closing" &&
    intent.root === options.root && intent.action === state.closing_plan?.action &&
    intent.plan_id === state.plan?.plan_id && intent.started_at === state.started_at &&
    intent.review_revision_sha256 === state.plan?.review_revision_sha256;
}

async function reconcileClosingWithoutReplay(
  state: RemediationState,
  options: ClosingOptions,
  intent: ClosingIntent,
  runLogger?: RunLogger,
): Promise<RemediationState> {
  const resultPath = join(options.artifactsDir, CLOSING_RESULT_FILENAME);
  const verified = intent.verified_state;
  if (!matchesClosingIntent(state, options, intent) || !verified || !intent.report_inputs ||
      !matchesClosingIntent(verified, options, intent)) {
    throw new UnresolvedClosingActionError(resultPath);
  }
  const path = join(options.artifactsDir, CLOSING_RECONCILIATION_FILENAME);
  const blocked = (problem?: string) => new UnresolvedClosingActionError(resultPath, {
    path, receiptSha256: intent.sha256, ...(problem ? { problem } : {}),
  });
  let submitted: unknown;
  try {
    submitted = await readOptionalJsonFile<unknown>(path);
  } catch {
    throw blocked("The reconciliation file could not be read as JSON.");
  }
  if (submitted === undefined) throw blocked();
  if (submitted === null || typeof submitted !== "object" ||
      !("receipt_sha256" in submitted) || submitted.receipt_sha256 !== intent.sha256 ||
      !("disposition" in submitted) || (submitted.disposition !== "observed" && submitted.disposition !== "abandoned") ||
      !("note" in submitted) || typeof submitted.note !== "string" ||
      !submitted.note.trim() || submitted.note.length > 2000) {
    throw blocked("The reconciliation is invalid or does not match the current receipt.");
  }
  // Even a positive operator observation does not attest the action as green.
  const result: ClosingResult = {
    contract_version: "remediate-code-closing-result/v1alpha1",
    action: intent.action, status: "unresolved", commands: intent.receipts,
    reconciliation: {
      receipt_sha256: intent.sha256, disposition: submitted.disposition, note: submitted.note.trim(),
      interrupted_command: intent.in_flight,
    },
  };
  const context = { ...intent.report_inputs, endedAt: new Date().toISOString() };
  await options.assertOwnership?.();
  await writePendingCloseReport(resultPath, result, verified, context);
  return reportRecordedClose(verified, options, result, context, runLogger, true);
}

async function reconcileClosingTag(
  state: RemediationState,
  options: ClosingOptions,
  intent: ClosingIntent,
  runLogger?: RunLogger,
): Promise<RemediationState> {
  const path = join(options.artifactsDir, CLOSING_RESULT_FILENAME);
  // Only tool-owned evidence for this exact run, a previously absent tag and
  // an exact observed target can authorize report-only recovery.
  if (!matchesClosingIntent(state, options, intent) || intent.action !== "tag" || !intent.verified_state ||
      !intent.report_inputs || !intent.tag_target ||
      JSON.stringify(intent.in_flight) !== JSON.stringify(["git", "tag", AUTO_REMEDIATION_TAG, intent.tag_target]) ||
      await readGitObjectId(options.root, AUTO_REMEDIATION_TAG_REF) !== intent.tag_target) {
    throw new UnresolvedClosingActionError(path);
  }

  const result: ClosingResult = {
    contract_version: "remediate-code-closing-result/v1alpha1",
    action: "tag", status: "success", commands: intent.receipts,
    observed_git_ref: { ref: AUTO_REMEDIATION_TAG_REF, object_id: intent.tag_target },
  };
  const verified = intent.verified_state;
  const context = { ...restoreLegacyTagFloorProof(intent.report_inputs, intent.tag_target), endedAt: new Date().toISOString() };
  await options.assertOwnership?.();
  await writePendingCloseReport(path, result, verified, context);
  return reportRecordedClose(verified, options, result, context, runLogger, true);
}

function restoreLegacyTagFloorProof<T extends Omit<CloseReportContext, "endedAt">>(context: T, target: string | undefined): T {
  // Before floorPassed was stored, a tool-owned exact tag target could only
  // have been admitted after an observed check. If neither suite ran, that
  // check was the floor. Do not infer evidence for other closing actions.
  if (context.floorPassed !== undefined || !target || context.testSubject?.head !== target ||
      context.combinedTest.ran || context.e2eResult.ran) return context;
  return { ...context, floorPassed: true };
}

/** Recover only a recorded successful local commit. Approval for delivery is separate. */
async function recoverPreparedLocal(
  state: RemediationState,
  options: ClosingOptions,
  intent: ClosingIntent,
): Promise<boolean> {
  if (!isDeliveryAction(intent.action) || !intent.preparation || intent.delivery ||
      intent.in_flight !== null || !intent.started_at || !intent.review_revision_sha256 ||
      !matchesClosingIntent(state, options, intent) || !intent.verified_state ||
      !matchesClosingIntent(intent.verified_state, options, intent) || !intent.report_inputs) return false;
  const run = closingRunner(options);
  // Older receipts can corroborate the exact commit from Git's ordinary
  // commit summary, but only if the abbreviated ID still resolves uniquely.
  const priorSummary = intent.receipts?.at(-1)?.stdout?.match(/^\[[^\n]+ ([0-9a-f]{4,64})\] /mu);
  const candidate = intent.prepared_candidate ??
    (priorSummary ? await readGitObjectId(options.root, priorSummary[1]!, run) : undefined);
  if (!candidate || (!intent.prepared_candidate && (!priorSummary || !candidate.startsWith(priorSummary[1]!)))) return false;
  const body = {
    ...intent.preparation, root: intent.root, plan_id: intent.plan_id,
    started_at: intent.started_at, review_revision_sha256: intent.review_revision_sha256,
    action: intent.action, candidate, receipts: intent.receipts,
  };
  const checkpoint = { ...body, sha256: contentSha256(body) };
  if (!matchesPreparation(state, options, checkpoint) || !await candidateMatches(options, checkpoint)) return false;
  await options.assertOwnership?.();
  await writeJsonFile(join(options.artifactsDir, CLOSING_RESULT_FILENAME), { prepared_local: checkpoint });
  return true;
}

/** Resume after the authorized action, including when a report write failed before state became complete. */
export async function retryIncompleteCloseReport(
  state: RemediationState,
  options: ClosingOptions,
  runLogger?: RunLogger,
): Promise<RemediationState | undefined> {
  if (!options.assertOwnership) {
    return new StateStore(options.artifactsDir).withActiveOperator(async assertOwnership =>
      retryIncompleteCloseReport(state, { ...options, assertOwnership }, runLogger));
  }
  const saved = await readClosingRecord(options.artifactsDir);
  if (saved && "in_progress" in saved) {
    const intent = saved.in_progress;
    if (await recoverPreparedLocal(state, options, intent)) return;
    return intent.action === "tag"
      ? reconcileClosingTag(state, options, intent, runLogger)
      : reconcileClosingWithoutReplay(state, options, intent, runLogger);
  }
  if (!saved || !("pending_report" in saved)) return;
  const { pending_report: retry, ...closingResult } = saved;
  const verified = retry?.verified_state;
  if (!retry || !verified?.plan || !state.plan || (state.status !== "complete" && state.status !== "closing") ||
      verified.plan.plan_id !== state.plan.plan_id || verified.started_at !== state.started_at ||
      verified.plan.review_revision_sha256 !== state.plan.review_revision_sha256 ||
      verified.closing_plan?.action !== state.closing_plan?.action) {
    throw new Error("Saved reporting retry does not match this remediation run and closing plan.");
  }
  if (retry.sha256 !== contentSha256([closingResult, verified, retry.context])) {
    throw new Error("Saved closing result or reporting inputs changed. Cannot retry reporting.");
  }
  if (isDeliveryAction(closingResult.action) && closingResult.status === "success" &&
      (!closingActionCompleted(closingResult) ||
        stableStringify(verified.closing_plan?.closing_action_preview?.delivery) !== stableStringify(closingResult.delivery))) {
    throw new UnresolvedClosingActionError(join(options.artifactsDir, CLOSING_RESULT_FILENAME));
  }
  let tagTarget: string | undefined;
  if (closingResult.action === "tag" && closingResult.status === "success") {
    tagTarget = closingResult.observed_git_ref?.ref === AUTO_REMEDIATION_TAG_REF
      ? closingResult.observed_git_ref.object_id
      : closingResult.commands.find(({ command, exit_code }) => exit_code === 0 && command.length === 4 &&
        command[0] === "git" && command[1] === "tag" && command[2] === AUTO_REMEDIATION_TAG)?.command[3];
  }
  return reportRecordedClose(verified, options, closingResult,
    restoreLegacyTagFloorProof(retry.context, tagTarget), runLogger, true);
}

async function reportRecordedClose(
  state: RemediationState,
  options: ClosingOptions,
  closingResult: ClosingResult,
  context: CloseReportContext,
  runLogger: RunLogger | undefined,
  reportingRetry: boolean,
): Promise<RemediationState> {
  const recovery = await readRunRecoveryFacts(options.artifactsDir, state);
  const { completeState: completed, outcomesReport } = await finishCloseReport(state, options, closingResult, context, recovery, runLogger, reportingRetry);
  const assertOwnership = options.assertOwnership!;
  // Keep the receipt until publication and any required archival finish. Both
  // may be retried without re-running the authorized closing action.
  await assertOwnership();
  await new StateStore(options.artifactsDir).saveState(completed, assertOwnership);
  if (options.publishReport) {
    await options.publishReport(completed, assertOwnership);
  } else {
    await presentReportStep(options.root, options.artifactsDir, completed, assertOwnership);
  }
  const archived = await cleanupArchivedCloseScratch(
    options, completed, context.combinedTest, context.e2eResult, closingResult,
    runLogger, context.landingGates, outcomesReport, context.floorPassed,
  );
  if (archived && recovery.read_error === undefined) {
    await assertOwnership();
    await writeJsonFile(join(options.artifactsDir, CLOSING_RESULT_FILENAME), closingResult);
  }
  return completed;
}

async function finishCloseReport(
  state: RemediationState,
  options: ClosingOptions,
  closingResult: ClosingResult,
  { combinedTest, e2eResult, floorPassed, landingGates, contractReviews, testSubject, endedAt }: CloseReportContext,
  recovery: RunRecovery,
  runLogger?: RunLogger,
  reportingRetry = false,
): Promise<{ completeState: RemediationState; outcomesReport: RemediationOutcomesReport }> {
  // 5. Generate remediation-report.md and remediation-outcomes.json
  const entries = collectReportEntries(state);

  // Hydrate original coverage-only sources before ANY outcome or verification
  // projection. Reading them after building outcomes silently loses excluded
  // originals from the otherwise self-contained source report.
  const outcomeCoverage = await buildOutcomeCoverageLedger(state, options);
  if (outcomeCoverage) state.plan_coverage = outcomeCoverage;

  const finalGate = await readFinalGateReport(options.artifactsDir);
  const outcomesReport = buildRemediationOutcomesReport(
    state,
    closingResult,
    finalGate,
    recovery,
    contractReviews,
  );
  // No run-log line for the gate here ON PURPOSE: the gate already records its
  // own outcome at evaluation time (`recordFinalGateOutcome`), so a second line
  // at close would be a duplicate — and `kind: "outcome"` at close means "one
  // per finding", which a run-level line would quietly break.
  // One run-log line per outcome, plus a summary line for the artifact write.
  for (const outcome of reportingRetry ? [] : outcomesReport.outcomes) {
    runLogger?.event({
      phase: "close",
      kind: "outcome",
      obligation: "closing",
      note: `${outcome.finding_id} [${outcome.lens}] → ${outcome.outcome} (rework ${outcome.rework_count})`,
    });
  }

  // Workers may have appended opt-in reflections during document/implement
  // dispatch; parse leniently (malformed lines skipped) and surface them in the
  // report. Workers own the file — it is read-only here.
  const feedbackText = await readOptionalTextFile(
    join(options.artifactsDir, AGENT_FEEDBACK_FILENAME),
  );
  const closeFeedback = feedbackText
    ? parseReflectionsNdjson(feedbackText)
    : { reflections: [], discarded: [] };
  if (!reportingRetry) reportDiscardedReflections(closeFeedback.discarded, "remediate-code");
  const reportContent = buildRemediationReportMarkdown(
    state,
    entries,
    closingResult,
    e2eResult,
    outcomesReport,
    combinedTest,
    closeFeedback.reflections,
    landingGates,
  );

  const outcomesFile: RemediationOutcomesReport & {
    started_at?: string;
    ended_at: string;
    step_count: number;
    combined_test_result: ReturnType<typeof closeSuiteEvidence> & {
      suite_name?: string;
      executed_command?: string;
      duration_ms: number;
    };
    e2e_result: ReturnType<typeof closeSuiteEvidence>;
    closing_result: {
      action: ClosingAction;
      status: string;
      commands: ClosingCommandResult[];
      observed_git_ref?: ClosingResult["observed_git_ref"];
      delivery?: ClosingDeliveryTarget;
      nondelivery_reason?: string;
      reconciliation?: ClosingReconciliation;
      leftover_files?: string[];
    };
    plan_coverage?: OutcomeCoverageLedger;
  } = {
    ...outcomesReport,
    ...(state.started_at ? { started_at: state.started_at } : {}),
    ended_at: endedAt,
    step_count: state.step_count ?? 0,
    combined_test_result: {
      ...closeSuiteEvidence(combinedTest),
      ...(combinedTest.suite_name ? { suite_name: combinedTest.suite_name } : {}),
      ...(combinedTest.executed_command ? { executed_command: combinedTest.executed_command } : {}),
      duration_ms: combinedTest.duration_ms,
    },
    e2e_result: closeSuiteEvidence(e2eResult),
    closing_result: {
      action: closingResult.action,
      status: closingResult.status,
      commands: closingResult.commands,
      ...(closingResult.observed_git_ref ? { observed_git_ref: closingResult.observed_git_ref } : {}),
      ...(closingResult.delivery ? { delivery: closingResult.delivery } : {}),
      ...(closingResult.nondelivery_reason ? { nondelivery_reason: closingResult.nondelivery_reason } : {}),
      ...(closingResult.reconciliation ? { reconciliation: closingResult.reconciliation } : {}),
      // Untouched-user-dirt set collectStagingFiles left alone (never staged) —
      // see ClosingResult.leftover_files / ClosingActionPreviewSchema.leftover_files.
      ...(closingResult.leftover_files?.length
        ? { leftover_files: closingResult.leftover_files }
        : {}),
    },
    ...(outcomeCoverage ? { plan_coverage: outcomeCoverage } : {}),
  };

  // Serialized-output boundary: the close phase is the producer of
  // `remediation-outcomes.json`, so it runs its own finished value through the
  // owning schema before persisting it. The on-disk shape is a superset of the
  // shared subset, so the non-strict schema tolerates the run-level extras and
  // refuses only a missing/malformed REQUIRED field of the owning contract —
  // here, BEFORE the write, so a refusal leaves none of the four artifacts
  // written for a consumer to find much later.
  assertValidRemediationOutcomesReport(outcomesFile);

  const outputDir = outputDirFor(options.artifactsDir);

  // 6. Write verification_report.json for the contract pipeline closing phase.
  const verificationReport = buildVerificationReport(state, options, closingResult, combinedTest, endedAt, e2eResult, testSubject, floorPassed);
  const verificationReportPath = join(outputDir, "verification_report.json");
  const completeState: RemediationState = { ...state, status: "complete" };

  // Keep the phase lock until every in-flight write settles, including on a reporting retry.
  await options.assertOwnership?.();
  const writes = await Promise.allSettled([
    writeTextFile(join(outputDir, REMEDIATION_REPORT_FILENAME), reportContent),
    writeJsonFile(join(outputDir, REMEDIATION_OUTCOMES_FILENAME), outcomesFile),
    writeJsonFile(verificationReportPath, verificationReport),
    writeJsonFile(join(outputDir, "remediation-state.complete.json"), completeState),
  ]);
  const failure = writes.find(write => write.status === "rejected");
  if (failure) throw failure.reason;
  runLogger?.event({
    phase: "close",
    kind: "artifact_write",
    obligation: "closing",
    artifact: "remediation-outcomes.json",
    note: `${outcomesReport.total} outcome(s)`,
  });
  runLogger?.event({
    phase: "close",
    kind: "artifact_write",
    obligation: "closing",
    artifact: "verification_report.json",
    note: `overall_status=${verificationReport.overall_status}, findings=${verificationReport.findings.length}`,
  });
  runLogger?.event({
    phase: "close",
    kind: "artifact_write",
    obligation: "closing",
    artifact: "remediation-state.complete.json",
    note: "complete remediation state preserved for retry/recovery",
  });
  console.log("Remediation report generated.");

  return { completeState, outcomesReport };
}
