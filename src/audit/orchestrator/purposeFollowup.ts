// sites-pinned: tests/purpose-followup.test.mjs, tests/purpose-workflow.test.mjs
import { z } from "zod";
import { ReviewSubmissionSchema, type ReviewSourceRef } from "../../shared/types/reviewQuestion.js";
import type { ReviewFindingHold } from "../../shared/types/questionReviewReport.js";
import { measurePurposeCoverage, type SourceInventory, type SourceRegion } from "./purposeCoverage.js";
import { acceptPurposeSubmission, type PurposeReportBinding } from "./purposeReport.js";
import { PurposeTraceSchema } from "./purposeFlowCoverage.js";

const nonblank = z.string().trim().min(1);
const region = z.strictObject({
  path: z.string().min(1), start_line: z.number().int().positive(), end_line: z.number().int().positive(),
});
export const PurposeSupportResultSchema = z.strictObject({
  narrative: nonblank, inspected: z.array(region), unresolved: z.array(nonblank),
  purpose_traces: z.array(PurposeTraceSchema).optional(),
  submission: ReviewSubmissionSchema.optional(),
});
export const PurposeSupportVerificationSchema = z.strictObject({
  inspected: z.array(region),
  decisions: z.array(z.strictObject({
    claim_id: z.string().min(1), disposition: z.enum(["confirmed", "rejected", "unresolved"]),
    reason: nonblank, source_refs: z.array(region),
  })),
});

/** Exact citations must be covered by the reviewer's own inspection union. */
function isInspected(ref: ReviewSourceRef, inspection: readonly SourceRegion[]): boolean {
  const { start_line: start, end_line: end } = ref;
  if (start === undefined) return false;
  let cursor = start;
  for (const span of inspection.filter(item => item.path === ref.path).sort((a, b) => a.start_line - b.start_line)) {
    if (span.start_line > cursor) break;
    cursor = Math.max(cursor, span.end_line + 1);
    if (cursor > (end ?? start)) return true;
  }
  return false;
}

export function acceptPurposeSupport(
  binding: PurposeReportBinding, result: { inspected: readonly SourceRegion[]; submission?: unknown },
  sources: SourceInventory, acceptedAt: string,
) {
  measurePurposeCoverage(sources, [{ owner: binding.lensId, regions: result.inspected }]);
  if (result.submission === undefined) return undefined;
  const { record } = acceptPurposeSubmission(binding, result.submission, acceptedAt);
  const { submission } = record;
  const inspected = submission.inspected_sources;
  if (!submission.answer.findings.length || inspected.some(ref => !isInspected(ref, result.inspected))) {
    throw new Error("A follow-up submission requires candidate findings and inspection included in the follow-up result.");
  }
  for (const finding of submission.answer.findings) {
    const observations = submission.answer.observations.filter(obs => finding.observation_ids?.includes(obs.observation_id));
    const refs = [...finding.source_refs, ...observations.flatMap(obs => obs.source_refs)];
    const anchored = finding.source_refs.some(ref => isInspected(ref, binding.primaryRegions));
    if (finding.kind !== "confirmed_defect" || !anchored || refs.some(ref => !isInspected(ref, result.inspected))) {
      throw new Error("A follow-up candidate must be a defect anchored to the requested regions with precise inspected support.");
    }
  }
  return submission;
}

export function verifyPurposeSupport(
  submission: z.infer<typeof ReviewSubmissionSchema>,
  result: z.infer<typeof PurposeSupportVerificationSchema>, sources: SourceInventory,
) {
  measurePurposeCoverage(sources, [{ owner: submission.question_id, regions: result.inspected }]);
  const remaining = new Map(submission.answer.findings.map(finding => [finding.finding_id, finding]));
  const held: ReviewFindingHold[] = [];
  for (const decision of result.decisions) {
    const finding = remaining.get(decision.claim_id);
    if (!finding) {
      throw new Error("Unknown or duplicate follow-up verification claim: " + decision.claim_id);
    }
    remaining.delete(decision.claim_id);
    const { source_refs: refs } = decision;
    if (refs.some(ref => !isInspected(ref, result.inspected)) ||
        (decision.disposition === "confirmed" && !finding.source_refs.some(anchor => isInspected(anchor, refs))) ||
        (decision.disposition === "rejected" && !refs.length)) {
      throw new Error("A verification requires exact independently inspected source: check an original citation for confirmation or cite decisive refuting code for rejection.");
    }
    if (decision.disposition !== "confirmed") held.push({
      answer_id: submission.submission_id, finding_id: decision.claim_id,
      disposition: decision.disposition, reason: decision.reason,
    });
  }
  if (remaining.size) throw new Error("Missing follow-up verification decisions: " + [...remaining.keys()].join(", "));
  return held;
}
