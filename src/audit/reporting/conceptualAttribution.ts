// sites-pinned: none - Test-suite reduction removed the bound test.
import { uniqueSorted } from "audit-tools/shared";
import type { ConceptualAttribution } from "../../shared/types/conceptualAttribution.js";
import type { QuestionReviewReport } from "../../shared/types/questionReviewReport.js";
import type { ConceptualReviewAdjudication } from "../types/conceptualAdjudication.js";

/** Uses the accepted judge's actual links, never finding titles or audit lenses. */
export function projectConceptualAttribution(
  adjudication: ConceptualReviewAdjudication,
  review: QuestionReviewReport,
): ConceptualAttribution {
  const perspectives = adjudication.contributors.filter(row => row.role === "perspective");
  const perspectiveIds = new Set(perspectives.map(row => row.contributor_id));
  const signals = new Map(review.signal_dispositions?.map(row => [row.signal_id, row.question_id]));
  const findingsByQuestion = new Map<string, string[]>();
  for (const finding of review.findings) {
    for (const id of finding.question_ids) {
      const prior = findingsByQuestion.get(id) ?? [];
      prior.push(finding.canonical_finding_id);
      findingsByQuestion.set(id, prior);
    }
  }
  const candidates = adjudication.candidate_dispositions.map(row => ({
    candidate_id: row.candidate_id, contributor_id: row.contributor_id, source_finding_id: row.source_finding_id,
    ...(adjudication.candidate_titles?.[row.candidate_id] ? { title: adjudication.candidate_titles[row.candidate_id] } : {}),
    disposition: row.disposition, target_final_finding_ids: row.target_final_finding_ids,
    verification_status: row.verification_status, rationale: row.rationale,
  }));
  const byCandidate = new Map(candidates.map(row => [row.candidate_id, row]));
  const finals = adjudication.final_finding_shares.map(row => {
    const id = row.final_finding_id;
    const question = signals.get(`design-conceptual:${id}`);
    const noticedBy = uniqueSorted(row.contributors.filter(share =>
      perspectiveIds.has(share.contributor_id) && share.source_candidate_ids.length > 0).map(share => share.contributor_id));
    return {
      final_finding_id: id,
      ...(adjudication.final_titles?.[id] ? { title: adjudication.final_titles[id] } : {}),
      source_candidate_ids: uniqueSorted(row.contributors.flatMap(share => share.source_candidate_ids)),
      perspective_ids: noticedBy,
      judge_added: noticedBy.length === 0,
      ...(question ? { follow_up_question_id: question } : {}),
      linked_question_finding_ids: uniqueSorted(question ? findingsByQuestion.get(question) ?? [] : []),
    };
  });
  const contributors = adjudication.contributors.map(({ lane_id: _lane, prompt_path: _prompt, result_path: _result, ...row }) => {
    const id = row.contributor_id;
    const own = candidates.filter(candidate => candidate.contributor_id === id);
    const surviving = finals.filter(final => row.role === "judge" ? final.judge_added : final.perspective_ids.includes(id));
    return {
      ...row,
      candidates: own.length, rejected: own.filter(candidate => candidate.disposition === "rejected").length,
      surviving_final_ids: uniqueSorted(surviving.map(final => final.final_finding_id)),
      exclusive_final_ids: row.role === "judge" ? [] : uniqueSorted(surviving.filter(final => final.perspective_ids.length === 1).map(final => final.final_finding_id)),
      shared_final_ids: uniqueSorted(surviving.filter(final => final.perspective_ids.length > 1).map(final => final.final_finding_id)),
      judge_confirmed_final_ids: uniqueSorted(surviving.filter(final => final.source_candidate_ids.some(candidateId => {
        const candidate = byCandidate.get(candidateId);
        return candidate?.contributor_id === id && candidate.verification_status === "judge_confirmed";
      })).map(final => final.final_finding_id)),
    };
  });
  const pairs = perspectives.flatMap((left, i) => perspectives.slice(i + 1).map(right => {
    const ids: [string, string] = [left.contributor_id, right.contributor_id];
    return { perspective_ids: ids, final_finding_ids: uniqueSorted(finals.filter(final =>
      ids.every(id => final.perspective_ids.includes(id))).map(final => final.final_finding_id)) };
  }));
  return { round_id: adjudication.round_id, contributors, candidates, finals, overlaps: pairs.filter(row => row.final_finding_ids.length) };
}
