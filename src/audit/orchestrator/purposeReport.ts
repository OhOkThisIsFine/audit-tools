// sites-pinned: tests/purpose-report.test.mjs, tests/purpose-followup.test.mjs
import { z } from "zod";
import { hashContent } from "../../shared/hash.js";
import { uniqueSorted } from "../../shared/compareCodeUnits.js";
import type { AuditRead } from "../../shared/types/finding.js";
import {
  QuestionAuditFindingsReportSchema, questionClaimKey, type ReviewFindingConsolidation, type ReviewFindingHold, type ReviewFindingNarrowing,
} from "../../shared/types/questionReviewReport.js";
import {
  REVIEW_QUESTION_CONTRACT_VERSION, ReviewPlanSchema,
  ReviewSubmissionSchema, type CurrentQuestionDependencies, type ReviewAcceptedAnswer,
  type ReviewDependency, type ReviewEvidence, type ReviewQuestion,
} from "../../shared/types/reviewQuestion.js";
import {
  acceptQuestionReview, indexQuestionDependencies, type AuditQuestionBinding,
} from "../cli/dispatch/questionReviewAcceptance.js";
import { buildQuestionAuditFindingsReport, type SharedCauseGroup } from "../reporting/questionReport.js";
import type { SourceInventory, SourceRegion } from "./purposeCoverage.js";
import { canonicalPurposeLensId, purposeDigest, type PurposePlan } from "./purposePlanning.js";

const schema_version = REVIEW_QUESTION_CONTRACT_VERSION;
const assessment = "assessment";
type LensPlan = PurposePlan["lenses"][number];

export interface PurposeReportBinding extends AuditQuestionBinding {
  lensId: string;
  primaryRegions: LensPlan["primary_regions"];
  distinctContribution: string;
}

export function purposeSubmissionJsonSchema() {
  return z.toJSONSchema(ReviewSubmissionSchema);
}

/** Bind the exact challenged prompt and the immutable source it may cite. */
export function makePurposeReportBinding(input: {
  snapshotId: string;
  lens: LensPlan;
  sources: SourceInventory;
  evidence?: readonly ReviewEvidence[];
  followupKey?: string;
}): PurposeReportBinding {
  const { snapshotId, lens, sources } = input;
  const sourceFiles = Object.entries(sources).map(([path, source]) => {
    const normalized = source.replaceAll("\r\n", "\n");
    return {
      path,
      line_count: normalized.length === 0 ? 0
        : normalized.split("\n").length - (normalized.endsWith("\n") ? 1 : 0),
      fingerprint: hashContent(normalized),
    };
  });
  const assigned = new Set([...lens.primary_regions, ...lens.inspect_regions].map(ref => ref.path));
  const sourceDependencies = sourceFiles.filter(file => assigned.has(file.path)).map(file => ({
    kind: "source" as const, key: file.path, fingerprint: file.fingerprint,
  }));
  const question_id = "purpose:" + lens.id + (input.followupKey ? ":followup:" + input.followupKey : "");
  const evidence = (input.evidence ?? []).filter(item => item.snapshot_id === snapshotId);
  const revision_id = purposeDigest({ snapshotId, lens, sourceDependencies, evidence,
    ...(input.followupKey ? { followupKey: input.followupKey } : {}),
  });
  const identity = { schema_version, snapshot_id: snapshotId, question_id, revision_id } as const;
  const reportLens = canonicalPurposeLensId(lens.id);
  const question: ReviewQuestion = {
    ...identity,
    lens: reportLens,
    inventory_item_ids: [question_id],
    expected_outcome: lens.purpose,
    requested_parts: [{ part_id: assessment, expectation: lens.purpose }],
    source_dependencies: sourceDependencies,
    evidence_dependencies: [],
    plan_status: "active",
  };
  return {
    lensId: lens.id,
    primaryRegions: lens.primary_regions,
    distinctContribution: lens.distinct_contribution,
    question,
    assignment: {
      ...identity,
      assignment_id: purposeDigest({ question_id, revision_id }),
      authorized_scope: { include: uniqueSorted(sourceFiles.map(file => file.path)), exclude: [] },
      suggested_sources: [...lens.primary_regions, ...lens.inspect_regions],
      available_evidence_ids: evidence.map(item => item.evidence_id),
    },
    sourceFiles,
    evidence,
    dependencies: [
      ...sourceDependencies,
      { kind: "membership", key: question_id, fingerprint: revision_id },
    ],
  };
}

/** Validate a lead response before spending a challenger dispatch. */
export function acceptPurposeSubmission(
  binding: PurposeReportBinding, submitted: unknown, acceptedAt: string,
  accepted: readonly ReviewAcceptedAnswer[] = [],
) {
  const submission = ReviewSubmissionSchema.parse(submitted);
  const [part] = submission.answer.parts;
  if (submission.answer.parts.length !== 1 || part?.part_id !== assessment ||
      part.outcome !== submission.answer.outcome) {
    throw new Error("Purpose review requires one assessment part matching the answer outcome.");
  }
  if (submission.inspected_sources.some(ref => ref.start_line === undefined || ref.end_line === undefined)) {
    throw new Error("Purpose inspection requires an exact source region, not file-only claims.");
  }
  const inspected = (reference: { path: string; start_line?: number; end_line?: number }) => {
    if (reference.start_line === undefined) return false;
    let cursor = reference.start_line;
    for (const span of submission.inspected_sources
      .filter(span => span.path === reference.path)
      .sort((a, b) => a.start_line! - b.start_line!)) {
      if (span.start_line! > cursor) break;
      cursor = Math.max(cursor, span.end_line! + 1);
      if (cursor > (reference.end_line ?? reference.start_line)) return true;
    }
    return false;
  };
  for (const observation of submission.answer.observations) {
    if (observation.kind === "source_confirmed" &&
        (!observation.source_refs.length || !observation.source_refs.every(inspected))) {
      throw new Error("Purpose observation cites source outside declared inspection.");
    }
  }
  for (const finding of submission.answer.findings) {
    if (finding.kind === "confirmed_defect" && (!finding.source_refs.length ||
        finding.source_refs.some(ref => ref.start_line === undefined) ||
        !submission.answer.observations.some(obs => obs.kind === "source_confirmed" &&
          finding.observation_ids?.includes(obs.observation_id) &&
          obs.source_refs.some(ref => ref.start_line !== undefined)))) {
      throw new Error("A purpose defect requires a source-anchored location and supporting observation.");
    }
    if (finding.kind === "confirmed_defect" && !finding.source_refs.every(inspected)) {
      throw new Error("Purpose defect cites source outside declared inspection.");
    }
  }
  return acceptQuestionReview(accepted, binding, submission, acceptedAt);
}

/**
 * Produce the same accepted-answer and canonical-finding contract used by
 * remediation. Unresolved challenges block actionable projection for that
 * lens, without editing or inventing the reviewer's original response.
 */
export function buildPurposeReport(input: {
  bindings: readonly PurposeReportBinding[];
  submissions: readonly unknown[];
  auditRead: AuditRead | null;
  coverageGapPaths: readonly string[];
  coverageScopePaths?: readonly string[];
  requireSourceCoverage?: boolean;
  otherInspectionRegions?: readonly SourceRegion[];
  analyzerCoverageGaps?: readonly string[];
  materialGaps?: readonly string[];
  unresolvedLensIds?: readonly string[];
  acceptedAt: string;
  consolidations?: readonly ReviewFindingConsolidation[];
  sharedCauseGroups?: readonly SharedCauseGroup[];
  findingHolds?: readonly ReviewFindingHold[];
  findingNarrowings?: ReviewFindingNarrowing[] | undefined;
}) {
  const byId = new Map(input.bindings.map(binding => [binding.question.question_id, binding]));
  const lensIds = new Set(input.bindings.map(binding => binding.lensId));
  if (byId.size !== input.bindings.length) {
    throw new Error("Duplicate purpose report binding.");
  }
  if (!input.bindings.length) throw new Error("A purpose report requires at least one lens binding.");
  const snapshot_id = input.bindings[0]!.question.snapshot_id;
  if (input.bindings.some(binding => binding.question.snapshot_id !== snapshot_id)) {
    throw new Error("Purpose report bindings name different snapshots.");
  }
  const unresolved = new Set(input.unresolvedLensIds ?? []);
  if ([...unresolved].some(id => !lensIds.has(id))) throw new Error("Challenge names an unknown lens.");
  const accepted: ReviewAcceptedAnswer[] = [];
  for (const submitted of input.submissions) {
    const identity = ReviewSubmissionSchema.pick({ question_id: true }).passthrough().parse(submitted);
    const binding = byId.get(identity.question_id);
    if (!binding) throw new Error("Purpose submission names an unissued question.");
    const result = acceptPurposeSubmission(binding, submitted, input.acceptedAt, accepted);
    if (result.kind === "accepted") accepted.push(result.record);
  }
  const inspectedFiles = new Map(input.bindings[0]!.sourceFiles.map(file => [file.path, file.line_count]));
  const countedPaths = new Set(input.coverageScopePaths ?? inspectedFiles.keys());
  if ([...countedPaths].some(path => !inspectedFiles.has(path))) throw new Error("Purpose coverage scope names an unissued file.");
  const uncoveredPaths = new Set(input.coverageGapPaths);
  if ([...uncoveredPaths].some(path => !countedPaths.has(path))) {
    throw new Error("Purpose coverage gap names an unissued file.");
  }
  const spansByFile = new Map<string, { start: number; end: number }[]>();
  const allInspections = [
    ...accepted.flatMap(answer => answer.submission.inspected_sources),
    ...(input.otherInspectionRegions ?? []),
  ];
  for (const ref of allInspections) {
    const start = ref.start_line;
    const end = ref.end_line;
    const lineCount = inspectedFiles.get(ref.path);
    if (lineCount === undefined || start === undefined || end === undefined ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > lineCount) {
      throw new Error("Unissued or invalid inspection region in the purpose report.");
    }
    const fileSpans = spansByFile.get(ref.path);
    if (fileSpans) fileSpans.push({ start, end });
    else spansByFile.set(ref.path, [{ start, end }]);
  }
  for (const [path, lineCount] of inspectedFiles) {
    let through = 0;
    for (const span of (spansByFile.get(path) ?? []).sort((a, b) => a.start - b.start)) {
      if (span.start > through + 1) break;
      through = Math.max(through, span.end);
    }
    if (countedPaths.has(path) && through < lineCount) uncoveredPaths.add(path);
  }
  const gaps = uniqueSorted([...uncoveredPaths]);
  const dependenciesByQuestion = new Map<string, CurrentQuestionDependencies>();
  const sourceIndex = indexQuestionDependencies(input.bindings[0]!.sourceFiles.map(file => ({
    kind: "source", key: file.path, fingerprint: file.fingerprint,
  })));
  const evidence = new Map<string, ReviewEvidence>();
  for (const binding of input.bindings) {
    for (const item of binding.evidence) {
      const previous = evidence.get(item.evidence_id);
      if (previous && purposeDigest(previous) !== purposeDigest(item)) throw new Error("Conflicting purpose review evidence ID.");
      evidence.set(item.evidence_id, item);
    }
    const local: ReviewDependency[] = [
      ...binding.dependencies,
      ...binding.evidence.flatMap(item => item.dependencies),
    ];
    dependenciesByQuestion.set(binding.question.question_id, { sourceIndex, local });
  }
  const plan = ReviewPlanSchema.parse({
    schema_version,
    snapshot_id,
    inventory: input.bindings.map(binding => ({
      inventory_item_id: binding.question.question_id,
      kind: "operation",
      title: binding.question.expected_outcome,
      contract_refs: [],
      source_refs: binding.primaryRegions,
      scope: "in_scope",
    })),
    questions: input.bindings.map(binding => unresolved.has(binding.lensId) ? {
      ...binding.question,
      plan_status: "blocked",
      plan_reason: "An independent lens challenge is unresolved; the submitted claims are retained, not actionable.",
    } : binding.question),
    omissions: [],
    lens_decisions: [...new Map(input.bindings.map(binding => [binding.question.lens, binding])).values()].map(binding => ({
      lens: binding.question.lens,
      decision: "selected",
      reason: binding.distinctContribution,
    })),
  });
  const report = buildQuestionAuditFindingsReport({
    plan, accepted, evidence: [...evidence.values()], dependenciesByQuestion,
    ...(input.consolidations === undefined ? {} : { consolidations: input.consolidations }),
    ...(input.sharedCauseGroups === undefined ? {} : { sharedCauseGroups: input.sharedCauseGroups }),
    ...(input.findingHolds === undefined ? {} : { findingHolds: input.findingHolds }),
    ...(input.findingNarrowings === undefined ? {} : { findingNarrowings: input.findingNarrowings }),
    auditRead: input.auditRead,
    fileCoverage: {
      admitted_count: countedPaths.size,
      inspected_count: countedPaths.size - gaps.length,
      gaps,
      ...(input.requireSourceCoverage === false ? { required: false } : {}),
    },
    ...(input.analyzerCoverageGaps === undefined ? {} : { analyzerCoverageGaps: input.analyzerCoverageGaps }),
    ...(input.materialGaps === undefined ? {} : { materialGaps: input.materialGaps }),
  });
  // The canonical projection must account for every active confirmed claim.
  // A consolidation may change the row count, but never erase a member's source identity.
  const sourceKey = ({ question_id, revision_id, finding_id }: { question_id: string; revision_id: string; finding_id: string }) =>
    JSON.stringify([question_id, revision_id, finding_id]);
  const retained = new Set(report.findings.flatMap(finding => (finding.question_review_sources ?? []).map(sourceKey)));
  const held = new Set((input.findingHolds ?? []).map(hold => questionClaimKey(hold.answer_id, hold.finding_id)));
  for (const { submission } of accepted) {
    if (unresolved.has(byId.get(submission.question_id)!.lensId)) continue;
    for (const finding of submission.answer.findings) {
      if (finding.kind === "confirmed_defect" && !retained.has(sourceKey(finding)) &&
        !held.has(questionClaimKey(submission.submission_id, finding.finding_id))) {
        throw new Error("Confirmed purpose claim lost from final projection without a disposition: " +
          JSON.stringify({ answer_id: submission.submission_id, finding_id: finding.finding_id }));
      }
    }
  }
  return QuestionAuditFindingsReportSchema.parse(report);
}
