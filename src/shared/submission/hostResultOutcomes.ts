// sites-pinned: none - Test-suite reduction removed the bound test.
// (the remedy map decides which section a refusal renders under, so inverting
// any entry moves a work item to the wrong heading in the semantic-review
// prompt)
/**
 * Shared recording and trailing-state diagnostics for host-result ingestion.
 *
 * The audit and remediation draws classify different domain failures, but the
 * host boundary has one durable story: a submission was refused, or a prior
 * refusal was subsequently accepted. This module owns that story and keeps
 * the ledger reader separate from each draw's message renderer.
 */
import {
  appendSubmissionEvent,
  isIngestEvent,
  readSubmissionLedger,
  SUBMISSION_LEDGER_EVENT_CONTRACT_VERSION,
  type SubmissionEventKind,
  type SubmissionLedgerEvent,
} from "./submissionLedger.js";
import type {
  SubmissionIssue,
  SubmissionIssueCode,
  WorkloadIssueCode,
} from "./submissionClassifier.js";

/** The accepted/rejected pair supplied by either host-result boundary. */
export interface HostResultOutcomes<TIssueCode extends string = string> {
  readonly issues: readonly SubmissionIssue<TIssueCode>[];
  readonly acceptedIds: readonly string[];
}

/** A refusal whose ingest state has not subsequently been cleared. */
export type TrailingSubmissionRefusal = SubmissionLedgerEvent<string>;

/**
 * Read trailing refusals once for a batch. Non-ingest rows (`expected`,
 * `dispatched`, and `lane_outcome`) do not alter the answer; an acceptance,
 * recovery, or operator withdrawal clears a prior rejection.
 */
export async function readTrailingSubmissionRefusals(
  artifactsDir: string,
  submissionIds?: readonly string[],
  options?: { readonly runId?: string },
): Promise<ReadonlyMap<string, TrailingSubmissionRefusal>> {
  const wanted = submissionIds === undefined ? undefined : new Set(submissionIds);
  const last = new Map<string, TrailingSubmissionRefusal>();
  for (const event of await readSubmissionLedger(artifactsDir)) {
    if (wanted !== undefined && !wanted.has(event.submission_id)) continue;
    if (options?.runId !== undefined && event.run_id !== options.runId) continue;
    if (!isIngestEvent(event.kind)) continue;
    if (event.kind === "rejected") {
      // A repeated missing observation is not substantive history and must
      // never erase a prior malformed/contract/domain refusal.
      if (event.issue_code !== "submission_missing") {
        last.set(event.submission_id, event);
      }
    } else {
      last.delete(event.submission_id);
    }
  }
  return last;
}

/**
 * WHAT THE READER OF A REFUSAL MUST DO ABOUT IT — the one thing a rendered
 * ingest report is for.
 *
 * Four answers, because there are four:
 *
 *  - `wait`     — nothing was written yet. The remedy is patience.
 *  - `repair`   — something WAS written and refused. The remedy is a corrected
 *                 result at the bound path.
 *  - `none`     — the submission is settled and no work remains. The item is
 *                 finished (its binding is already accepted), or the refusal is
 *                 about the run's own persisted documents rather than about any
 *                 result, and the tool repairs it itself.
 *  - `operator` — no worker can fix it: the plan, the run's recorded state or
 *                 the tool's own limit is at fault. The remedy is to stop the
 *                 item and report it (owner review of prompt 20, 2026-09-18 —
 *                 before this, such a refusal rendered as a repair the worker
 *                 could never make).
 *
 * The third answer is the one that was missing first. `duplicate_submission_id` and
 * the audit draw's `workload_stale` were rendered beside the repairable
 * refusals, under one paragraph telling the reader to repair the result and
 * write it again — so a reader who obeyed went looking for a work item the
 * republished workload does not carry, because the item is no longer pending.
 * Obedience has to be sufficient (owner review 2026-09-17, prompt 13).
 *
 * NOT the same vocabulary as {@link WORK_ITEM_OUTCOMES} below, and the two must
 * not be merged. That one answers "what state is this item observed to be in",
 * derived from evidence the run holds (a corroborated commit). This one answers
 * "what should the reader do", derived from the issue CODE alone. An item can be
 * `awaiting_result` with no refusal to remedy at all.
 *
 * The code is authoritative, never the message: a draw's prose may be reworded
 * at any time and the answer must not move with it.
 */
export type IssueRemedy = "wait" | "repair" | "none" | "operator";

/**
 * The remedy of every SHARED submission code. A draw that adds its own codes
 * builds its own `Record<ItsCodeUnion, IssueRemedy>` by spreading this one — the
 * record type is what makes a new code state its remedy to compile, rather than
 * defaulting into whichever section a filter happens to leave it in.
 */
export const SUBMISSION_ISSUE_REMEDY: Readonly<
  Record<SubmissionIssueCode, IssueRemedy>
> = {
  submission_missing: "wait",
  submission_read_failed: "operator",
  submission_malformed: "repair",
  submission_contract_invalid: "repair",
  submission_rejected: "repair",
  // Shared default for a settled duplicate ID. Audit serializes acceptance,
  // skips an accepted binding on replay, and checks result identity before duplicates.
  duplicate_submission_id: "none",
};

/**
 * The remedy of every shared WORKLOAD code — spread beside
 * {@link SUBMISSION_ISSUE_REMEDY} by each draw.
 */
export const WORKLOAD_ISSUE_REMEDY: Readonly<Record<WorkloadIssueCode, IssueRemedy>> = {
  // Not about any one result: the run's own persisted workload carries a
  // contract version this build no longer mints. The ingest returns it so the
  // same call walks on to the re-prepare, which rewrites the document. Nothing
  // is asked of the host.
  workload_stale: "none",
};

/**
 * Is this issue an OBSERVATION that nothing has been written yet, rather than a
 * refusal of something that WAS written?
 *
 * Kept as its own name because four call sites read exactly this question, and
 * derived from {@link SUBMISSION_ISSUE_REMEDY} so the "wait" answer has ONE
 * home. A draw-specific code is absent from the shared record and so is not a
 * missing observation — which is what every caller already assumed.
 *
 * The distinction was the whole point of the original two-way split. "The host
 * has not finished" and "the host's work was refused" are different facts with
 * different remedies, and a rendering that gives them one shape forces every
 * reader (a host parser, an operator, a retry loop) to special-case the message
 * text to tell them apart. That is exactly what the measured friction was: a
 * host parser special-casing the string "no result file exists".
 */
export function isMissingObservation<TIssueCode extends string>(
  issue: SubmissionIssue<TIssueCode>,
): boolean {
  return SUBMISSION_ISSUE_REMEDY[issue.code as SubmissionIssueCode] === "wait";
}

/**
 * WHAT ONE WORK ITEM'S OUTCOME LOOKS LIKE to the host that has to finish it.
 *
 * The three were previously one channel ("Result status requiring attention"),
 * which forced every reader to parse message text to tell "not written yet"
 * from "written and refused". They differ in REMEDY — one is patience, the
 * other is a repair — so they are stated separately, and the classification is
 * a CODE, never prose.
 *
 * `missing_result_with_commit` is the case the outcomes contract was blind to:
 * the item's edits LANDED (the run holds a corroborated commit for it) but no
 * result file exists at the bound path. It read as absent progress, and the
 * work disappeared into a null — the measured friction. It is progress the host
 * must be told about, because the repair is not "write the result from scratch"
 * but "write the result for the commit that is already there".
 */
export const WORK_ITEM_OUTCOMES = [
  /** Nothing exists at the bound path, and nothing landed for it. */
  "awaiting_result",
  /** Nothing exists at the bound path, but a corroborated commit DID land. */
  "missing_result_with_commit",
  /** Something was written and refused; the named issue is the repair. */
  "rejected",
] as const;

export type WorkItemOutcome = (typeof WORK_ITEM_OUTCOMES)[number];

/**
 * Add the prior substantive refusal to a currently missing issue.
 *
 * Historic codes stay in the message as evidence. The caller supplies the
 * current draw's shared `submission_rejected` replacement code, so an
 * untrusted ledger value is never asserted into a draw-specific enum.
 */
export function enrichMissingSubmissionIssues<TIssueCode extends string>(
  issues: readonly SubmissionIssue<TIssueCode>[],
  refusals: ReadonlyMap<string, TrailingSubmissionRefusal>,
  replacementCode: TIssueCode,
): SubmissionIssue<TIssueCode>[] {
  return issues.map((issue) => {
    if (issue.code !== "submission_missing") return issue;
    const submissionId = issue.work_item_id ?? issue.submission_id;
    if (submissionId === undefined) return issue;
    const refusal = refusals.get(submissionId);
    if (refusal === undefined) return issue;
    return {
      ...issue,
      message:
        `${issue.message}; the previous submission was refused` +
        ` (${refusal.issue_code ?? "unknown"})` +
        `${refusal.message ? `: ${refusal.message}` : ""}`,
      code: replacementCode,
    };
  });
}

/**
 * Content identity of one ledger event, across the two optional fields that
 * carry its detail. The ONE home for "is this the same event", shared by the
 * batch recorder below (dedupe against a submission's trailing row) and by the
 * audit draw's single-lane recorder (`recordLaneOutcome`), which needs the same
 * question answered for the same reason: an append that already landed must not
 * land twice when the caller re-enters.
 */
export function eventSignature(
  kind: SubmissionEventKind,
  issueCode: string | undefined,
  message: string | undefined,
): string {
  return [kind, issueCode ?? "", message ?? ""].join("|");
}

/**
 * Which submissions a ledger already records as ACCEPTED, from ONE read.
 *
 * The question is about HISTORY, not about the last row, and the ledger IS the
 * history. A recorder whose append must land AT MOST ONCE per submission
 * lifetime asks this: a submission whose acceptance is followed by a later
 * rejection (the host resubmitted at the bound path and the repair failed
 * again) has an accepted already recorded, so a "is the TRAILING row an
 * accepted?" test reads the rejection, concludes nothing landed, and appends a
 * second `accepted` for work the fold already consumed.
 *
 * Read once per BATCH — the fold commit records its whole staged register in a
 * loop, so a per-lane read is O(events) scans of the same growing file.
 */
export interface SubmissionIngestHistory {
  /**
   * Submissions with an `accepted` row behind them. The BINDING is readonly,
   * the SET is not: a recorder that appends an accepted adds its own id here,
   * so one ledger read serves a whole batch and the view stays consistent with
   * what this pass just recorded.
   */
  readonly accepted: Set<string>;
  /** Staged acceptance identities, grouped by the stable lane submission ID. */
  readonly stagedAcceptances: Map<string, Set<string>>;
}

export async function readSubmissionIngestHistory(
  artifactsDir: string,
  options?: { readonly runId?: string },
): Promise<SubmissionIngestHistory> {
  const accepted = new Set<string>();
  const stagedAcceptances = new Map<string, Set<string>>();
  for (const event of await readSubmissionLedger(artifactsDir)) {
    if (options?.runId !== undefined && event.run_id !== options.runId) continue;
    if (!isIngestEvent(event.kind)) continue;
    // `accepted` only, not `accepted_via_recovery`: the recovery verb is a
    // different, operator-driven act with its own record, and folding the two
    // would let one suppress the other's row.
    if (event.kind !== "accepted") continue;
    accepted.add(event.submission_id);
    if (event.acceptance_id !== undefined) {
      let ids = stagedAcceptances.get(event.submission_id);
      if (!ids) stagedAcceptances.set(event.submission_id, ids = new Set());
      ids.add(event.acceptance_id);
    }
  }
  return { accepted, stagedAcceptances };
}

/**
 * Record raw host-ingest outcomes. The caller must pass the un-enriched issue
 * list so a missing poll that carries an old diagnostic cannot recursively
 * rewrite that diagnostic into the ledger. History is read once per batch.
 */
export async function recordHostResultOutcomes<TIssueCode extends string = string>(
  artifactsDir: string,
  runId: string,
  outcomes: HostResultOutcomes<TIssueCode>,
  options?: { readonly scopeToRunId?: string },
): Promise<void> {
  if (outcomes.issues.length === 0 && outcomes.acceptedIds.length === 0) return;
  const last = new Map<string, SubmissionLedgerEvent<string>>();
  for (const event of await readSubmissionLedger(artifactsDir)) {
    if (
      options?.scopeToRunId !== undefined &&
      event.run_id !== options.scopeToRunId
    ) {
      continue;
    }
    if (isIngestEvent(event.kind)) last.set(event.submission_id, event);
  }
  const append = async (
    submissionId: string,
    event: Omit<
      SubmissionLedgerEvent<string>,
      "contract_version" | "run_id" | "submission_id" | "lane" | "recorded_at"
    >,
  ): Promise<void> => {
    const previous = last.get(submissionId);
    if (
      previous !== undefined &&
      eventSignature(previous.kind, previous.issue_code, previous.message) ===
        eventSignature(event.kind, event.issue_code, event.message)
    ) {
      return;
    }
    const recorded: SubmissionLedgerEvent<string> = {
      contract_version: SUBMISSION_LEDGER_EVENT_CONTRACT_VERSION,
      run_id: runId,
      submission_id: submissionId,
      lane: submissionId,
      ...event,
      recorded_at: new Date().toISOString(),
    };
    await appendSubmissionEvent(artifactsDir, recorded);
    last.set(submissionId, recorded);
  };

  for (const submissionId of outcomes.acceptedIds) {
    // A first-try acceptance has no drift to record. Rejection and withdrawal
    // need a new acceptance; an existing recovery must never be relabelled clean.
    const priorKind = last.get(submissionId)?.kind;
    if (priorKind !== "rejected" && priorKind !== "removed_by_operator") continue;
    await append(submissionId, { kind: "accepted" });
  }
  for (const issue of outcomes.issues) {
    const submissionId = issue.work_item_id ?? issue.submission_id;
    if (submissionId === undefined) continue;
    const prior = last.get(submissionId);
    // Missing is an observation, not a new substantive refusal. Preserve the
    // prior reason while the host has not yet rewritten the bound file.
    if (
      issue.code === "submission_missing" &&
      prior?.kind === "rejected" &&
      prior.issue_code !== "submission_missing"
    ) {
      continue;
    }
    await append(submissionId, {
      kind: "rejected",
      issue_code: issue.code,
      message: issue.message,
    });
  }
}
