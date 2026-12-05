// sites-pinned: none - Test-suite reduction removed the bound test.
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import {
  countBy,
  FindingSchema,
  FindingVerificationStatusSchema,
  isFileMissingError,
  isJsonParseError,
  isRecord,
  laneAssetsDir,
  readOptionalJsonFile,
  writeJsonFile,
} from "audit-tools/shared";
import type { Finding } from "../types.js";

const PercentageSchema = z.number().finite().min(0).max(100);

export const ConceptualRoundContributorSchema = z
  .object({
    contributor_id: z.string().min(1),
    perspective: z.string().min(1),
    perspective_instruction_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    lane_id: z.string().min(1),
    prompt_path: z.string().min(1),
    result_path: z.string().min(1),
  })
  .strict();

export const ConceptualReviewRoundManifestSchema = z
  .object({
    schema_version: z.literal(1),
    mode: z.literal("deep"),
    round_id: z.string().min(1),
    perspectives: z.array(ConceptualRoundContributorSchema).min(1),
    judge: z
      .object({
        contributor_id: z.string().min(1),
        lane_id: z.string().min(1),
        prompt_path: z.string().min(1),
        result_path: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type ConceptualReviewRoundManifest = z.infer<
  typeof ConceptualReviewRoundManifestSchema
>;

export const CONCEPTUAL_REVIEW_ROUND_FILENAME =
  "conceptual-review-round.json";

export function conceptualReviewRoundManifestPath(
  artifactsDir: string,
): string {
  return join(laneAssetsDir(artifactsDir), CONCEPTUAL_REVIEW_ROUND_FILENAME);
}

export async function writeConceptualReviewRoundManifest(
  artifactsDir: string,
  manifest: ConceptualReviewRoundManifest,
): Promise<void> {
  await writeJsonFile(
    conceptualReviewRoundManifestPath(artifactsDir),
    ConceptualReviewRoundManifestSchema.parse(manifest),
  );
}

export async function readConceptualReviewRoundManifest(
  artifactsDir: string,
): Promise<ConceptualReviewRoundManifest | undefined> {
  const value = await readOptionalJsonFile<unknown>(
    conceptualReviewRoundManifestPath(artifactsDir),
  );
  return value === undefined
    ? undefined
    : ConceptualReviewRoundManifestSchema.parse(value);
}

export async function clearConceptualReviewRoundManifest(
  artifactsDir: string,
): Promise<void> {
  try {
    await unlink(conceptualReviewRoundManifestPath(artifactsDir));
  } catch (error) {
    if (!isFileMissingError(error)) throw error;
  }
}

export const ConceptualCandidateDispositionSchema = z
  .object({
    candidate_id: z.string().min(1),
    contributor_id: z.string().min(1),
    source_finding_id: z.string().min(1),
    disposition: z.enum(["retained", "merged", "rejected"]),
    target_final_finding_ids: z.array(z.string().min(1)),
    modification_percent: PercentageSchema,
    rationale: z.string().trim().min(1),
    /**
     * The judge's claim about whether this candidate's named defect is present
     * at HEAD. REQUIRED, never optional: an optional field defaults to silence,
     * and silence is the defect (134 candidates across two live runs, zero
     * rejections, one of them a candidate the judge itself reported as already
     * fixed and merged at 70% modification).
     */
    verification_status: FindingVerificationStatusSchema,
    /**
     * What the judge checked, and what it found. Required exactly when the
     * status is not `asserted` and REFUSED when it is: that makes a
     * `judge_confirmed` or `refuted_at_head` claim cost something and leaves
     * `asserted` the cheap path, so the note cannot decay into boilerplate
     * stamped on every candidate.
     */
    verification_note: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((disposition, ctx) => {
    const asserted = disposition.verification_status === "asserted";
    if (asserted && disposition.verification_note !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verification_note"],
        message: `candidate ${disposition.candidate_id}: verification_note is not permitted on an asserted candidate`,
      });
    }
    if (!asserted && disposition.verification_note === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verification_note"],
        message: `candidate ${disposition.candidate_id}: verification_status "${disposition.verification_status}" requires a verification_note stating what was checked`,
      });
    }
  });

/**
 * The findings a design-review host may SUBMIT, on EVERY design-review door:
 * the contract-assessment pass, the shallow conceptual pass, each deep-fan-out
 * perspective, and the judge. It carries the "Conceptual" name no longer
 * (owner decision, 2026-09-17) because the contract pass answers to the same
 * item contract — the perspective loader parsed each item with it while the
 * contract and shallow-conceptual doors parsed nothing at all, so one submission
 * shape was refused on one path and stamped `grounded` on another.
 *
 * `verification_status`,
 * `severity_downgraded_from`, `evidence_lane`, `lead_lineage` and
 * `question_review_sources` are omitted for
 * the same reason `WorkerFindingSchema` omits `grounding`: each is derived or
 * STAMPED by the tool at ingest — the first from the per-candidate claims, the
 * second from the severity bar synthesis applies, the third from the lane the
 * finding arrived on, the fourth by the deterministic producer that emitted the
 * lead, and the fifth from question-review provenance — so a supplied value would bypass the derivation and be
 * un-cross-checkable. For `evidence_lane` the stakes are the bar itself:
 * synthesis reads it to decide whether a `critical` was ever asked for an
 * `evidence` array, so a host-supplied lane is a finding that excuses ITSELF
 * from the bar. For `lead_lineage` the stakes are the LEAD boundary: the field
 * is what marks a row as unconfirmed deterministic output, so a host that can
 * stamp it can dress its own claim as someone else's generation-bound heuristic
 * — or strip the mark off a real lead. The omit keeps it out of the parsed value
 * (this schema is not `.strict()`, so unlike the worker projection the omit is
 * what stops it being carried, not what makes a supplied key fail);
 * `refuseSuppliedToolVerdict` NAMES all of them, because a silently dropped
 * field teaches the host nothing.
 */
const TOOL_OWNED_FINDING_FIELDS = {
  verification_status: true,
  severity_downgraded_from: true,
  evidence_lane: true,
  lead_lineage: true,
  question_review_sources: true,
} as const;

export const SubmittedDesignFindingSchema = FindingSchema.omit(TOOL_OWNED_FINDING_FIELDS);

export const ConceptualFinalFindingShareSchema = z
  .object({
    final_finding_id: z.string().min(1),
    contributors: z
      .array(
        z
          .object({
            contributor_id: z.string().min(1),
            source_candidate_ids: z.array(z.string().min(1)),
            contribution_percent: PercentageSchema,
            rationale: z.string().trim().min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export const ConceptualJudgeSubmissionSchema = z
  .object({
    round_id: z.string().min(1),
    findings: z.array(SubmittedDesignFindingSchema),
    candidate_dispositions: z.array(ConceptualCandidateDispositionSchema),
    final_finding_shares: z.array(ConceptualFinalFindingShareSchema),
  })
  .strict();

export type ConceptualJudgeSubmission = z.infer<
  typeof ConceptualJudgeSubmissionSchema
>;

export interface ConceptualReviewContributor {
  contributor_id: string;
  role: "perspective" | "judge";
  perspective?: string;
  perspective_instruction_sha256?: string;
  prompt_sha256?: string;
  lane_id: string;
  prompt_path: string;
  result_path: string;
}

export interface ConceptualReviewAdjudication {
  schema_version: 1;
  generated_at: string;
  round_id: string;
  contributors: ConceptualReviewContributor[];
  candidate_dispositions: ConceptualJudgeSubmission["candidate_dispositions"];
  candidate_titles?: Record<string, string>;
  final_titles?: Record<string, string>;
  final_finding_shares: ConceptualJudgeSubmission["final_finding_shares"];
  /**
   * CANDIDATE-scoped counts, DERIVED by `buildConceptualReviewAdjudication` and
   * never read from the submission — an aggregate a judge supplied would let the
   * artifact self-certify its own outcome. Both are required, so an adjudication
   * that publishes no rejection rate cannot exist.
   *
   * These do NOT reconcile with the finding-scoped
   * `AuditFindingsSummary.verification_status_breakdown`, and are not meant to:
   * a merged candidate's final finding can still be quarantined ungrounded
   * downstream. Each is labelled by its population rather than reconciled into
   * one number that would have to hide the quarantine.
   */
  candidate_disposition_breakdown: Record<string, number>;
  candidate_verification_status_breakdown: Record<string, number>;
}

export function conceptualCandidateId(
  contributorId: string,
  findingId: string,
): string {
  return `${contributorId}::${findingId}`;
}

/**
 * Fold the judge's per-CANDIDATE verification claims into a per-FINDING status.
 * A final finding is `judge_confirmed` when at least one candidate that fed it
 * was; otherwise `asserted`. The fold is TOTAL by construction — a judge-added
 * finding has no candidate, and the shallow pass has no adjudication at all, and
 * both land on `asserted` rather than on an absent field, because absence is the
 * silence this vocabulary exists to end.
 *
 * `refuted_at_head` can never be emitted here: the validator forces a refuted
 * candidate to `rejected`, and a rejected candidate maps to no final finding.
 *
 * Derived, never host-supplied — the reason `verification_status` is omitted
 * from every submission schema. Returns new finding objects; the input is not
 * mutated.
 */
export function deriveConceptualVerificationStatus(
  findings: readonly Finding[],
  adjudication: ConceptualReviewAdjudication | undefined,
): Finding[] {
  const confirmedFinalIds = new Set<string>();
  for (const disposition of adjudication?.candidate_dispositions ?? []) {
    if (disposition.verification_status !== "judge_confirmed") continue;
    for (const finalId of disposition.target_final_finding_ids) {
      confirmedFinalIds.add(finalId);
    }
  }
  return findings.map((finding) => ({
    ...finding,
    verification_status: confirmedFinalIds.has(finding.id)
      ? ("judge_confirmed" as const)
      : ("asserted" as const),
  }));
}

class InvalidConceptualPerspectiveResult extends Error {}

export function parseConceptualPerspectiveFindings(value: unknown): Finding[] {
  const items = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.findings)
      ? value.findings
      : undefined;
  if (!items) {
    throw new InvalidConceptualPerspectiveResult("expected a findings array or an object with a findings array");
  }
  const supplied = suppliedToolVerdictIssue(items);
  if (supplied !== null) throw new InvalidConceptualPerspectiveResult(supplied);

  const parsed = z.array(SubmittedDesignFindingSchema).safeParse(items);
  if (!parsed.success) {
    // Zod messages may quote the invalid input, e.g. an enum value. Report
    // the schema location and diagnostic code, not the submitted value.
    const issue = parsed.error.issues[0]!;
    throw new InvalidConceptualPerspectiveResult(
      `findings${issue.path.map(part => typeof part === "number" ? `[${part}]` : `.${String(part)}`).join("")}: ${issue.code}; fix the field against the findings schema`,
    );
  }
  return parsed.data;
}

/** Safe operator feedback for invalid content, rather than bytes or raw parser errors. */
export function conceptualPerspectiveMalformedReason(error: unknown): string | undefined {
  if (error instanceof InvalidConceptualPerspectiveResult) return error.message;
  if (error instanceof z.ZodError) return "expected a valid review envelope bound to the current lane and inputs";
  if (isJsonParseError(error)) return "result file is not valid JSON";
  return undefined;
}

/** Invalid content at current manifest paths; never an infrastructure read failure. */
export class MalformedConceptualPerspectivesError extends Error {
  constructor(readonly failures: readonly { lane: string; path: string; reason: string }[]) {
    super(failures.map((failure) => failure.reason).join("\n\n"));
    this.name = "MalformedConceptualPerspectivesError";
  }
}

/**
 * Read exactly the perspective result paths named by the current-round
 * manifest. No directory scan is permitted: old round files may remain for
 * provenance, but they are never candidates in a later adjudication.
 */
export async function loadConceptualPerspectiveFindings(
  manifestInput: ConceptualReviewRoundManifest,
  readSubmission: (path: string, lane: string) => Promise<unknown>,
): Promise<Map<string, Finding[]>> {
  const manifest = ConceptualReviewRoundManifestSchema.parse(manifestInput);
  const out = new Map<string, Finding[]>();
  const seen = new Set<string>();
  const failures: { lane: string; path: string; reason: string }[] = [];
  for (const contributor of manifest.perspectives) {
    if (seen.has(contributor.contributor_id)) {
      throw new Error(`duplicate contributor ${contributor.contributor_id}`);
    }
    seen.add(contributor.contributor_id);
    try {
      const value = await readSubmission(contributor.result_path, contributor.lane_id);
      out.set(contributor.contributor_id, parseConceptualPerspectiveFindings(value));
    } catch (error) {
      // Do not turn an unreadable or missing file into a malformed submission.
      const reason = conceptualPerspectiveMalformedReason(error);
      if (reason === undefined) throw error;
      failures.push({
        lane: contributor.lane_id,
        path: contributor.result_path,
        reason: `conceptual perspective result ${contributor.result_path} is malformed: ${reason}`,
      });
    }
  }
  if (failures.length > 0) throw new MalformedConceptualPerspectivesError(failures);
  return out;
}

function fail(message: string): never {
  throw new Error(`invalid conceptual adjudication: ${message}`);
}

/**
 * The judge's own door into the finding contract. `ConceptualJudgeSubmissionSchema`
 * parses `findings` with the tool-owned verdicts OMITTED, which strips a supplied
 * value SILENTLY — so this pre-schema check NAMES the field, exactly as the
 * per-file host handoff does for `grounding`.
 *
 * It reports rather than throws, and is exported, because the ingest fold must
 * run it BEFORE it hands the submission to the schema: the fold's gate parses
 * with `ConceptualJudgeSubmissionSchema.safeParse` itself (to quarantine a bad
 * shape with a classified reason instead of throwing the fold), and that parse
 * has already stripped the field by the time `buildConceptualReviewAdjudication`
 * is reached. A check living only inside the builder therefore never fired on
 * the production path — a judge could supply a tool-owned verdict and be told
 * nothing, which is the exact silence the field omission exists to end.
 *
 * `evidence_lane` matters here more than the others: synthesis reads it to
 * decide whether a `critical` was ever asked for an `evidence` array, so a
 * host-supplied lane is a finding exempting ITSELF from the bar.
 *
 * `lead_lineage` matters for the same reason from the other direction: it is the
 * mark that says a row is unconfirmed deterministic output, so a submission that
 * can set it can also OMIT it on a lead it is re-emitting — the one field that
 * separates a lead from a verdict, controlled by the party the distinction
 * exists to constrain.
 *
 * Returns the issue message, or `null` when nothing was supplied.
 */
export function suppliedToolVerdictIssue(submission: unknown): string | null {
  // Two submission shapes reach this check, because every design-review door
  // now parses its items with `SubmittedDesignFindingSchema`: the judge's
  // `{round_id, findings, …}` object, and the bare findings array the contract,
  // shallow-conceptual and perspective doors carry. Both strip the same tool-owned
  // fields at the parse, so both must be told which one they supplied.
  const findings = Array.isArray(submission)
    ? submission
    : isRecord(submission) && Array.isArray(submission.findings)
      ? submission.findings
      : null;
  if (findings === null) return null;
  for (const [index, finding] of findings.entries()) {
    if (!isRecord(finding)) continue;
    for (const verdict of Object.keys(TOOL_OWNED_FINDING_FIELDS)) {
      if (verdict in finding) {
        return `findings[${index}].${verdict}: ${verdict} is derived at ingest and must not be supplied`;
      }
    }
  }
  return null;
}

/** {@link suppliedToolVerdictIssue} as the builder's refusal arm. */
function refuseSuppliedToolVerdict(submission: unknown): void {
  const issue = suppliedToolVerdictIssue(submission);
  if (issue !== null) fail(issue);
}


/**
 * Apply semantic invariants a schema alone cannot express. Percentages remain
 * judge-authored estimates; tooling verifies references, completeness, and
 * arithmetic rather than pretending to derive semantic credit mechanically.
 */
export function buildConceptualReviewAdjudication(params: {
  manifest: ConceptualReviewRoundManifest;
  perspectiveFindings: ReadonlyMap<string, readonly Finding[]>;
  submission: unknown;
  generatedAt: string;
  promptDigests?: ReadonlyMap<string, string>;
}): ConceptualReviewAdjudication {
  const manifest = ConceptualReviewRoundManifestSchema.parse(params.manifest);
  refuseSuppliedToolVerdict(params.submission);
  const submission = ConceptualJudgeSubmissionSchema.parse(params.submission);
  if (submission.round_id !== manifest.round_id) {
    fail(
      `stale round ${submission.round_id}; expected current round ${manifest.round_id}`,
    );
  }

  const perspectiveIds = new Set<string>();
  for (const contributor of manifest.perspectives) {
    if (perspectiveIds.has(contributor.contributor_id)) {
      fail(`duplicate contributor ${contributor.contributor_id}`);
    }
    perspectiveIds.add(contributor.contributor_id);
  }
  if (perspectiveIds.has(manifest.judge.contributor_id)) {
    fail(`judge contributor duplicates perspective ${manifest.judge.contributor_id}`);
  }

  const expectedCandidates = new Map<
    string,
    { contributorId: string; findingId: string; title: string }
  >();
  for (const contributor of manifest.perspectives) {
    const findings = params.perspectiveFindings.get(contributor.contributor_id);
    if (!findings) {
      fail(`missing perspective findings for ${contributor.contributor_id}`);
    }
    const seenFindingIds = new Set<string>();
    for (const finding of findings) {
      if (seenFindingIds.has(finding.id)) {
        fail(
          `duplicate source finding ${finding.id} from contributor ${contributor.contributor_id}`,
        );
      }
      seenFindingIds.add(finding.id);
      const id = conceptualCandidateId(contributor.contributor_id, finding.id);
      expectedCandidates.set(id, {
        contributorId: contributor.contributor_id,
        findingId: finding.id,
        title: finding.title,
      });
    }
  }

  const finalIds = new Set(submission.findings.map((finding) => finding.id));
  if (finalIds.size !== submission.findings.length) {
    fail("duplicate final finding id");
  }

  const dispositions = new Map<
    string,
    ConceptualJudgeSubmission["candidate_dispositions"][number]
  >();
  for (const disposition of submission.candidate_dispositions) {
    if (dispositions.has(disposition.candidate_id)) {
      fail(`duplicate candidate disposition ${disposition.candidate_id}`);
    }
    dispositions.set(disposition.candidate_id, disposition);
    const expected = expectedCandidates.get(disposition.candidate_id);
    if (!expected) {
      fail(`unknown candidate ${disposition.candidate_id}`);
    }
    if (
      disposition.contributor_id !== expected.contributorId ||
      disposition.source_finding_id !== expected.findingId ||
      disposition.candidate_id !==
        conceptualCandidateId(
          disposition.contributor_id,
          disposition.source_finding_id,
        )
    ) {
      fail(`candidate identity mismatch ${disposition.candidate_id}`);
    }
    for (const finalId of disposition.target_final_finding_ids) {
      if (!finalIds.has(finalId)) {
        fail(`unknown final finding ${finalId}`);
      }
    }
    if (
      disposition.disposition === "rejected" &&
      disposition.target_final_finding_ids.length > 0
    ) {
      fail(`rejected candidate ${disposition.candidate_id} maps to a final finding`);
    }
    // The single rule that closes NO-REJECTION-OUTCOME. A judge that has already
    // checked the named defect against HEAD and found it absent cannot then
    // launder the candidate into the final set at a high `modification_percent`
    // — the observed case. Rejection is the only disposition a refutation admits,
    // and `rejected` maps to no final finding, so `refuted_at_head` can never
    // reach `findings[]`.
    if (
      disposition.verification_status === "refuted_at_head" &&
      disposition.disposition !== "rejected"
    ) {
      fail(
        `refuted_at_head candidate ${disposition.candidate_id} must be rejected, not ${disposition.disposition}`,
      );
    }
    if (
      disposition.disposition !== "rejected" &&
      disposition.target_final_finding_ids.length === 0
    ) {
      fail(`${disposition.disposition} candidate ${disposition.candidate_id} has no final finding`);
    }
  }
  for (const expectedId of expectedCandidates.keys()) {
    if (!dispositions.has(expectedId)) {
      fail(`missing candidate disposition ${expectedId}`);
    }
  }

  const shareByFinal = new Map<
    string,
    ConceptualJudgeSubmission["final_finding_shares"][number]
  >();
  const citedShareEdges = new Set<string>();
  for (const finalShare of submission.final_finding_shares) {
    if (!finalIds.has(finalShare.final_finding_id)) {
      fail(`unknown final finding ${finalShare.final_finding_id}`);
    }
    if (shareByFinal.has(finalShare.final_finding_id)) {
      fail(`duplicate final finding share ${finalShare.final_finding_id}`);
    }
    shareByFinal.set(finalShare.final_finding_id, finalShare);

    const seenContributors = new Set<string>();
    let judgeShares = 0;
    let total = 0;
    for (const share of finalShare.contributors) {
      if (seenContributors.has(share.contributor_id)) {
        fail(
          `duplicate contributor ${share.contributor_id} for final finding ${finalShare.final_finding_id}; combine that contributor's source_candidate_ids into one entry with one combined contribution_percent and rationale`,
        );
      }
      seenContributors.add(share.contributor_id);
      total += share.contribution_percent;
      if (share.contributor_id === manifest.judge.contributor_id) {
        judgeShares += 1;
        if (share.source_candidate_ids.length > 0) {
          fail(`judge share for ${finalShare.final_finding_id} references source candidates`);
        }
        continue;
      }
      if (!perspectiveIds.has(share.contributor_id)) {
        fail(`unknown contributor ${share.contributor_id}`);
      }
      if (share.source_candidate_ids.length === 0) {
        fail(
          `perspective share ${share.contributor_id} for ${finalShare.final_finding_id} has no source candidate`,
        );
      }
    for (const candidateId of share.source_candidate_ids) {
      const edgeId = `${candidateId}\u0000${finalShare.final_finding_id}`;
      if (citedShareEdges.has(edgeId)) {
        fail(
          `candidate ${candidateId} is cited more than once for final finding ${finalShare.final_finding_id}`,
        );
      }
      citedShareEdges.add(edgeId);
      const candidate = dispositions.get(candidateId);
        if (!candidate) fail(`unknown candidate ${candidateId}`);
        if (candidate.contributor_id !== share.contributor_id) {
          fail(`candidate ${candidateId} belongs to another contributor`);
        }
        if (!candidate.target_final_finding_ids.includes(finalShare.final_finding_id)) {
          fail(
            `candidate ${candidateId} does not target final finding ${finalShare.final_finding_id}`,
          );
        }
      }
    }
    if (judgeShares !== 1) {
      fail(`final finding ${finalShare.final_finding_id} requires exactly one judge share`);
    }
    if (Math.abs(total - 100) > Number.EPSILON) {
      fail(`contribution shares for ${finalShare.final_finding_id} must total 100 (got ${total})`);
    }
  }
  for (const finalId of finalIds) {
    if (!shareByFinal.has(finalId)) {
      fail(`missing final finding share ${finalId}`);
    }
  }
  for (const disposition of dispositions.values()) {
    if (disposition.disposition === "rejected") continue;
    for (const finalId of disposition.target_final_finding_ids) {
      if (!citedShareEdges.has(`${disposition.candidate_id}\u0000${finalId}`)) {
        fail(
          `${disposition.disposition} candidate ${disposition.candidate_id} is not cited by final finding ${finalId}`,
        );
      }
    }
  }

  return {
    schema_version: 1,
    generated_at: params.generatedAt,
    round_id: manifest.round_id,
    contributors: [
      ...manifest.perspectives.map((contributor) => ({
        contributor_id: contributor.contributor_id,
        role: "perspective" as const,
        perspective: contributor.perspective,
        ...(contributor.perspective_instruction_sha256 ? { perspective_instruction_sha256: contributor.perspective_instruction_sha256 } : {}),
        ...(params.promptDigests?.has(contributor.lane_id) ? { prompt_sha256: params.promptDigests.get(contributor.lane_id)! } : {}),
        lane_id: contributor.lane_id,
        prompt_path: contributor.prompt_path,
        result_path: contributor.result_path,
      })),
      {
        contributor_id: manifest.judge.contributor_id,
        role: "judge",
        ...(params.promptDigests?.has(manifest.judge.lane_id) ? { prompt_sha256: params.promptDigests.get(manifest.judge.lane_id)! } : {}),
        lane_id: manifest.judge.lane_id,
        prompt_path: manifest.judge.prompt_path,
        result_path: manifest.judge.result_path,
      },
    ],
    candidate_dispositions: submission.candidate_dispositions,
    candidate_titles: Object.fromEntries([...expectedCandidates].map(([id, value]) => [id, value.title])),
    final_titles: Object.fromEntries(submission.findings.map(finding => [finding.id, finding.title])),
    final_finding_shares: submission.final_finding_shares,
    candidate_disposition_breakdown: countBy(
      submission.candidate_dispositions,
      (disposition) => disposition.disposition,
    ),
    candidate_verification_status_breakdown: countBy(
      submission.candidate_dispositions,
      (disposition) => disposition.verification_status,
    ),
  };
}
