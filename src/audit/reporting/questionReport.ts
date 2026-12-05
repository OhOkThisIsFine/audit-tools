// sites-pinned: tests/purpose-report.test.mjs, tests/purpose-followup.test.mjs
import { compareCodeUnits, stableStringify, uniqueSorted } from "audit-tools/shared";
import type { AuditRead } from "../../shared/types/finding.js";
import {
  REVIEW_QUESTION_CONTRACT_VERSION,
  type CurrentQuestionDependencies, type ReviewAcceptedAnswer, type ReviewAdjudication, type ReviewEvidence,
  type ReviewFindingClaim, type ReviewPlan, type ReviewQuestion, type ReviewReopenEvent,
} from "../../shared/types/reviewQuestion.js";
import {
  QUESTION_AUDIT_FINDINGS_CONTRACT_VERSION,
  canonicalQuestionFindingId, projectCanonicalQuestionFinding, questionClaimKey, questionPartHasSupport,
  type QuestionAuditFindingsReport, type QuestionReviewReport, type ReviewFindingHold,
} from "../../shared/types/questionReviewReport.js";
import { buildWorkBlockPartition } from "./workBlocks.js";
import { projectQuestionReview } from "../cli/dispatch/questionReviewAcceptance.js";

type QuestionRow = QuestionReviewReport["questions"][number];
type FindingRow = QuestionReviewReport["findings"][number];
type Decisions = QuestionReviewReport["consolidations"];
export type SharedCauseGroup = { sources: readonly Decisions[number]["sources"][number][] };
type Claim = { answerId: string; source: ReviewFindingClaim; actionable: boolean };

function addToIndex<T>(index: Map<string, T[]>, key: string, value: T): void {
  const entries = index.get(key);
  if (entries) entries.push(value);
  else index.set(key, [value]);
}

export interface QuestionReportInput {
  plan: ReviewPlan;
  accepted: readonly ReviewAcceptedAnswer[];
  evidence: readonly ReviewEvidence[];
  dependenciesByQuestion: ReadonlyMap<string, CurrentQuestionDependencies>;
  adjudications?: readonly ReviewAdjudication[];
  consolidations?: readonly Decisions[number][];
  findingNarrowings?: QuestionReviewReport["finding_narrowings"];
  sharedCauseGroups?: readonly SharedCauseGroup[];
  findingHolds?: readonly ReviewFindingHold[];
  reopens?: readonly ReviewReopenEvent[];
  auditRead: AuditRead | null;
  fileCoverage?: QuestionReviewReport["file_coverage"];
  analyzerCoverageGaps?: readonly string[];
  materialGaps?: readonly string[];
}

export function projectQuestionForReport(
  question: ReviewQuestion, history: readonly ReviewAcceptedAnswer[], adjudications: readonly ReviewAdjudication[],
  evidence: ReadonlyMap<string, ReviewEvidence>,
  dependencies: CurrentQuestionDependencies | undefined,
): { row: QuestionRow; claims: Claim[] } {
  const { current: live, stale } = projectQuestionReview(question, history, dependencies);
  const ids = new Set(live.map(({ submission }) => submission.submission_id));
  const decisions = adjudications.filter(decision => decision.question_id === question.question_id &&
    decision.revision_id === question.revision_id && decision.snapshot_id === question.snapshot_id &&
    decision.submission_ids.every(id => ids.has(id)));
  // Decisions apply only to the submissions actually adjudicated. A later
  // independent answer can disagree even following an earlier resolution.
  const inactive = new Set<string>();
  for (const decision of decisions) {
    if (decision.decision !== "resolved" || !decision.selected_submission_ids.length ||
        !decision.selected_submission_ids.every(id => decision.submission_ids.includes(id))) continue;
    for (const id of decision.submission_ids) {
      if (decision.selected_submission_ids.includes(id)) inactive.delete(id);
      else inactive.add(id);
    }
  }
  const effective = live.filter(({submission}) => !inactive.has(submission.submission_id));
  const supportedPartsByAnswer = new Map<string, {submission: ReviewAcceptedAnswer["submission"]; part: ReviewAcceptedAnswer["submission"]["answer"]["parts"][number]}[]>();
  for (const {submission} of effective) {
    for (const part of submission.answer.parts) {
      if (part.outcome === "findings") addToIndex(supportedPartsByAnswer, submission.submission_id, {submission, part});
    }
  }
  const stalePartIds = new Set(stale.flatMap(({submission}) => submission.answer.parts.map(part => part.part_id)));
  const latestDecisionsFirst = [...decisions].reverse();
  const conflicts: QuestionRow["conflicts"] = [];
  const parts = question.requested_parts.map(({ part_id, expectation }): QuestionRow["parts"][number] => {
    const answers = effective.flatMap(({ submission }) => submission.answer.parts.filter(part => part.part_id === part_id).map(part => {
      return { part, answerId: submission.submission_id, outcome: questionPartHasSupport(submission.answer, part, evidence) ? part.outcome : "inconclusive" as const };
    }));
    const answerIds = uniqueSorted(answers.map(answer => answer.answerId));
    const partAnswerIds = new Set(answerIds);
    const dispute = latestDecisionsFirst.find(decision => {
      let matched = 0;
      for (const id of decision.submission_ids) {
        if (partAnswerIds.has(id) && ++matched === 2) return true;
      }
      return false;
    })?.decision === "disputed";
    const findings = answers.some(answer => answer.outcome === "findings");
    const clean = answers.some(answer => answer.outcome === "clean");
    const gap = answers.some(answer => answer.outcome === "inconclusive");
    let state: QuestionRow["parts"][number]["state"];
    if (dispute || (findings && clean)) {
      state = "conflicted";
      conflicts.push({ part_id, answer_ids: answerIds });
    } else if (gap) state = "inconclusive";
    else if (findings) state = "findings";
    else if (clean) state = "clean";
    else if (stalePartIds.has(part_id)) state = "stale";
    else state = "unreviewed";
    return {
      part_id, expectation, state, accepted_answer_ids: answerIds,
      observation_ids: uniqueSorted(answers.flatMap(({ part }) => part.observation_ids)),
      reasons: uniqueSorted(answers.flatMap(({ part }) => part.reason ? [part.reason] : [])),
    };
  });
  const state: QuestionRow["state"] = conflicts.length ? "conflicted"
    : question.plan_status === "blocked" ? "blocked"
      : question.plan_status === "deferred" ? "deferred"
        : parts.some(part => part.state === "stale") ? "stale"
          : parts.every(part => part.state === "unreviewed") ? "unreviewed"
            : parts.some(part => part.state === "inconclusive" || part.state === "unreviewed") ? "inconclusive"
              : parts.some(part => part.state === "findings") ? "findings" : "clean";
  const active = question.plan_status !== "blocked" && question.plan_status !== "deferred" && conflicts.length === 0;
  const claims = history.flatMap(({ submission }) => {
    const counts = new Map<string, number>();
    for (const finding of submission.answer.findings) counts.set(finding.finding_id, (counts.get(finding.finding_id) ?? 0) + 1);
    // Old rejected-by-today's-rules data still belongs in the accepted history.
    // Ambiguous identities cannot name a projected claim.
    const displayed = new Set<string>();
    return submission.answer.findings.filter(source => {
      if (displayed.has(source.finding_id)) return false;
      displayed.add(source.finding_id);
      return true;
    }).map(source => ({
    answerId: submission.submission_id, source,
    actionable: counts.get(source.finding_id) === 1 && active && ids.has(submission.submission_id) && !inactive.has(submission.submission_id) &&
      source.kind === "confirmed_defect" && source.source_refs.length > 0 &&
      (supportedPartsByAnswer.get(submission.submission_id)?.some(({submission: effectiveSubmission, part}) =>
        questionPartHasSupport(effectiveSubmission.answer, part, evidence, source.observation_ids ?? [])) ?? false),
    }));
  });
  return {
    row: {
      question_id: question.question_id, revision_id: question.revision_id, lens: question.lens,
      inventory_item_ids: question.inventory_item_ids, expected_outcome: question.expected_outcome,
      plan_status: question.plan_status, ...(question.plan_reason === undefined ? {} : { plan_reason: question.plan_reason }),
      state, parts, accepted_answer_ids: uniqueSorted([...ids]), conflicts, finding_ids: [],
    },
    claims,
  };
}

function groupClaims(
  claims: Claim[], decisions: Decisions, accepted: ReadonlyMap<string, ReviewAcceptedAnswer>,
): Array<{ row: FindingRow; answerIds: string[] }> {
  const currentClaims = new Map(claims.map(claim => [questionClaimKey(claim.answerId, claim.source.finding_id), claim]));
  const pending = new Map(currentClaims);
  if (pending.size !== claims.length) throw new Error("Duplicate finding claim within an accepted submission.");
  const groups: Claim[][] = [];
  const groupedKeys = new Set<string>();
  for (const decision of decisions) {
    const keys = uniqueSorted(decision.sources.map(source => questionClaimKey(source.answer_id, source.finding_id)));
    const historical = decision.sources.map(({ answer_id, finding_id }) =>
      accepted.get(answer_id)?.submission.answer.findings.filter(source => source.finding_id === finding_id) ?? [],
    );
    if (keys.length < 2 || keys.length !== decision.sources.length ||
        historical.some(rows => rows.length !== 1 || rows[0]!.kind !== historical[0]?.[0]?.kind)) {
      throw new Error(`Consolidation ${decision.decision_id} must name distinct available claims of one kind.`);
    }
    // Check currency independently of grouping: the claims already consumed by
    // an applicable decision can still make a later overlapping one invalid.
    const rows = keys.flatMap(key => currentClaims.get(key) ?? []);
    // Old decisions remain history without consuming surviving individual claims.
    if (rows.length !== keys.length || rows.some(row => !row.actionable)) continue;
    if (keys.some(key => groupedKeys.has(key))) {
      throw new Error(`Consolidation ${decision.decision_id} overlaps a current decision.`);
    }
    for (const key of keys) groupedKeys.add(key);
    groups.push(rows);
    for (const key of keys) pending.delete(key);
  }
  groups.push(...[...pending.entries()].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, claim]) => [claim]));
  return groups.map(rows => {
    const canonical_finding_id = canonicalQuestionFindingId(rows.map(row => questionClaimKey(row.answerId, row.source.finding_id)));
    return { answerIds: rows.map(row => row.answerId), row: {
      canonical_finding_id, kind: rows[0]!.source.kind, actionable: rows.every(row => row.actionable),
      question_ids: uniqueSorted(rows.map(row => row.source.question_id)),
      sources: rows.map(row => row.source),
    }};
  }).sort((a, b) => compareCodeUnits(a.row.canonical_finding_id, b.row.canonical_finding_id));
}

/** Deterministic projection only: never update an accepted answer or infer a review from runtime output. */
export function buildQuestionAuditFindingsReport(input: QuestionReportInput): QuestionAuditFindingsReport {
  const acceptedById = new Map<string, ReviewAcceptedAnswer>();
  for (const row of input.accepted) {
    const id = row.submission.submission_id;
    const prior = acceptedById.get(id);
    if (prior && stableStringify(prior.submission) !== stableStringify(row.submission)) {
      throw new Error(`Conflicting content for accepted submission ${id}.`);
    }
    if (!prior) acceptedById.set(id, row);
  }
  const accepted = [...acceptedById.values()].sort((a, b) => compareCodeUnits(a.submission.submission_id, b.submission.submission_id));
  const historyByQuestion = new Map<string, ReviewAcceptedAnswer[]>();
  for (const answer of accepted) addToIndex(historyByQuestion, answer.submission.question_id, answer);
  const adjudications = [...input.adjudications ?? []];
  const adjudicationsByQuestion = new Map<string, ReviewAdjudication[]>();
  for (const decision of adjudications) addToIndex(adjudicationsByQuestion, decision.question_id, decision);
  const evidence = new Map(input.evidence.map(record => [record.evidence_id, record]));
  const projected = input.plan.questions.map(question => projectQuestionForReport(
    question, historyByQuestion.get(question.question_id) ?? [], adjudicationsByQuestion.get(question.question_id) ?? [],
    evidence, input.dependenciesByQuestion.get(question.question_id),
  ));
  const consolidations = [...input.consolidations ?? []];
  const findingHolds = [...input.findingHolds ?? []];
  const held = new Set(findingHolds.map(hold => questionClaimKey(hold.answer_id, hold.finding_id)));
  const claims = projected.flatMap(item => item.claims).map(claim =>
    held.has(questionClaimKey(claim.answerId, claim.source.finding_id))
      ? { ...claim, actionable: false }
      : claim);
  const groups = groupClaims(claims, consolidations, acceptedById);
  const findingIdsByQuestion = new Map<string, string[]>();
  for (const { row } of groups) {
    for (const questionId of row.question_ids) addToIndex(findingIdsByQuestion, questionId, row.canonical_finding_id);
  }
  const lensByQuestion = new Map<string, QuestionRow["lens"]>();
  const questions = projected.map(({ row }) => {
    if (!lensByQuestion.has(row.question_id)) lensByQuestion.set(row.question_id, row.lens);
    return { ...row, finding_ids: findingIdsByQuestion.get(row.question_id)?.slice() ?? [] };
  });
  const actionable = groups.filter(group => group.row.actionable);
  const narrowingByClaim = new Map(input.findingNarrowings?.map(row => [questionClaimKey(row.answer_id, row.finding_id), row]));
  const findings = actionable.map(({ row, answerIds }) => projectCanonicalQuestionFinding(
    row, lensByQuestion.get(row.sources[0]!.question_id)!,
    answerIds.map(id => acceptedById.get(id)!.submission),
    narrowingByClaim, input.findingNarrowings !== undefined,
  ));
  const canonicalByClaim = new Map(actionable.flatMap(({ row, answerIds }) =>
    row.sources.map((source, i) => [questionClaimKey(answerIds[i]!, source.finding_id), row.canonical_finding_id] as const)));
  const sharedCauseFindingIds = input.sharedCauseGroups?.map(group => {
    const sourceKeys = group.sources.map(source => questionClaimKey(source.answer_id, source.finding_id));
    if (new Set(sourceKeys).size !== sourceKeys.length) {
      throw new Error("A shared-cause group must not repeat a claim reference.");
    }
    const canonical = sourceKeys.map((key, i) => {
      const id = canonicalByClaim.get(key);
      if (!id) throw new Error("Shared cause names a claim that is not actionable: " + JSON.stringify(group.sources[i]));
      return id;
    });
    return uniqueSorted(canonical);
  });
  const work = buildWorkBlockPartition({
    findings,
    ...(sharedCauseFindingIds === undefined ? {} : { sharedCauseFindingIds }),
  });
  const counts = (key: "severity" | "lens"): Record<string, number> => Object.fromEntries(
    uniqueSorted(findings.map(finding => finding[key])).map(value => [value, findings.filter(finding => finding[key] === value).length]),
  );
  const mappedInventory = new Set(input.plan.questions.flatMap(question => question.inventory_item_ids));
  const unmapped = input.plan.inventory.some(item => item.scope === "in_scope" &&
    !mappedInventory.has(item.inventory_item_id));
  const completion = (input.materialGaps?.length ?? 0) > 0 || (input.fileCoverage?.required !== false && (input.fileCoverage?.gaps.length ?? 0) > 0) || questions.length === 0 || unmapped || input.plan.omissions.length > 0 ||
    findingHolds.some(hold => hold.disposition === "unresolved") ||
    questions.some(row => row.state !== "clean" && row.state !== "findings") ? "incomplete" : "complete";
  const question_review: QuestionReviewReport = {
    schema_version: REVIEW_QUESTION_CONTRACT_VERSION, snapshot_id: input.plan.snapshot_id,
    completion, questions, findings: groups.map(({ row }) => row), consolidations, adjudications, accepted,
    ...(findingHolds.length ? { finding_holds: findingHolds } : {}),
    ...(input.findingNarrowings === undefined ? {} : { finding_narrowings: input.findingNarrowings }),
    ...(input.materialGaps?.length ? { material_gaps: [...input.materialGaps] } : {}),
    ...(input.fileCoverage ? { file_coverage: input.fileCoverage } : {}),
    ...(input.analyzerCoverageGaps?.length ? { analyzer_coverage_gaps: [...input.analyzerCoverageGaps] } : {}),
    ...(input.reopens?.length ? { reopens: [...input.reopens] } : {}),
    inventory: input.plan.inventory, omissions: input.plan.omissions, lens_decisions: input.plan.lens_decisions,
    ...(input.plan.signal_dispositions === undefined ? {} : { signal_dispositions: input.plan.signal_dispositions }),
    evidence: [...input.evidence],
  };
  const currentAnswerIds = new Set(questions.flatMap(row => row.accepted_answer_ids));
  return {
    contract_version: QUESTION_AUDIT_FINDINGS_CONTRACT_VERSION, audit_read: input.auditRead, question_review,
    findings, coherence_trace: work.coherence_trace, work_blocks: work.blocks, work_block_seams: work.seams,
    summary: {
      finding_count: findings.length, work_block_count: work.blocks.length,
      severity_breakdown: counts("severity"), lens_breakdown: counts("lens"),
      audited_file_count: input.fileCoverage?.inspected_count ?? new Set(accepted.filter(answer =>
        currentAnswerIds.has(answer.submission.submission_id)).flatMap(
        answer => answer.submission.inspected_sources.map(ref => ref.path),
      )).size,
      excluded_file_count: new Set(input.plan.inventory.filter(item => item.scope === "excluded")
        .flatMap(item => item.source_refs.map(ref => ref.path))).size,
      runtime_validation_status_breakdown: {},
    },
  };
}
