// sites-pinned: none - Test-suite reduction removed the bound test.
import { z } from "zod";
import { SEVERITIES, severityRank } from "../../shared/types/lens.js";
import { questionClaimKey, type QuestionAuditFindingsReport, type ReviewFindingHold, type ReviewFindingNarrowing } from "../../shared/types/questionReviewReport.js";
import type { ReviewSubmission } from "../../shared/types/reviewQuestion.js";
import { measurePurposeCoverage, type SourceInventory, type SourceRegion } from "./purposeCoverage.js";
import { purposeDigest } from "./purposePlanning.js";

const id = z.string().min(1);
const prose = z.string().trim().min(1);
const claimRef = z.strictObject({ answer_id: id, finding_id: id });
const region = z.strictObject({ path: id, start_line: z.number().int().positive(), end_line: z.number().int().positive() });
const evidence = z.strictObject({ source: region, establishes: prose });
const check = z.strictObject({
  kind: z.literal("claim_challenge").optional().describe("Check one new contradiction of an undisputed lead claim. Omit for other checks."),
  members: z.array(claimRef).min(1), question: prose, regions: z.array(region).min(1),
});
export const PurposeSynthesisSchema = z.strictObject({
  relationships: z.array(z.strictObject({
    kind: z.enum(["same_defect", "shared_cause", "related", "disputed"]),
    members: z.array(claimRef).min(2), title: prose, rationale: prose, differences: prose,
    evidence: z.array(evidence).min(1), check_ids: z.array(id),
  })),
  disputes: z.array(z.strictObject({
    claim: claimRef, disposition: z.enum(["confirmed", "rejected", "unresolved"]),
    rationale: prose, evidence: z.array(evidence), check_ids: z.array(id),
  })),
  checks: z.array(check),
  unresolved: z.array(prose),
});
export const PurposeSynthesisCheckSchema = z.strictObject({
  answer: prose, outcome: z.enum(["established", "refuted", "inconclusive"]),
  claim_disposition: z.enum(["retain", "narrow", "reject", "unresolved"]).optional()
    .describe("Required for claim_challenge only. Judge the original claim and consequence, not the polarity of the source question."),
  narrowing: z.strictObject({retained_claim: prose, retained_consequence: prose, severity: z.enum(SEVERITIES), reason: prose}).optional(),
  inspected: z.array(region), evidence: z.array(evidence),
});
type Decision = z.infer<typeof PurposeSynthesisSchema>;
type Check = z.infer<typeof check>;
type CheckAnswer = z.infer<typeof PurposeSynthesisCheckSchema>;
type ClaimRef = z.infer<typeof claimRef>;
export type SynthesisCheckReceipt = { id: string; request: Check; answer: CheckAnswer };
const key = (ref: ClaimRef) => questionClaimKey(ref.answer_id, ref.finding_id);
const overlaps = (a: SourceRegion, b: SourceRegion) => a.path === b.path && a.start_line <= b.end_line && b.start_line <= a.end_line;
const contains = (outer: SourceRegion, inner: SourceRegion) => outer.path === inner.path && outer.start_line <= inner.start_line && outer.end_line >= inner.end_line;
const anchor = (ref: ReviewSubmission["answer"]["findings"][number]["source_refs"][number]) =>
  ref.start_line === undefined ? [] : [{ path: ref.path, start_line: ref.start_line, end_line: ref.end_line ?? ref.start_line }];
export const synthesisCheckId = (request: Check) => purposeDigest({
  members: request.members.map(key).sort(), question: request.question, regions: request.regions.map(r => JSON.stringify(r)).sort(),
  ...(request.kind ? { kind: request.kind } : {}),
});

export function validatePurposeSynthesisCheck(answer: CheckAnswer, request: Check, sources: SourceInventory) {
  if (request.kind === "claim_challenge") {
    if (!answer.claim_disposition || (answer.outcome === "inconclusive" && answer.claim_disposition !== "unresolved")) {
      throw new Error("A synthesis claim challenge needs an explicit claim disposition; an inconclusive check leaves the claim unresolved.");
    }
  } else if (answer.claim_disposition !== undefined) {
    throw new Error("Only a synthesis claim challenge can decide an original claim's disposition.");
  }
  if ((answer.claim_disposition === "narrow") !== (answer.narrowing !== undefined)) {
    throw new Error("Only an independent narrow disposition supplies the retained claim, consequence, and reason.");
  }
  measurePurposeCoverage(sources, [{ owner: "synthesis-check", regions: [...answer.inspected, ...answer.evidence.map(e => e.source)] }]);
  if ((answer.outcome !== "inconclusive" && (!answer.evidence.length ||
      !answer.evidence.some(e => request.regions.some(r => overlaps(r, e.source))))) ||
      answer.evidence.some(e => !answer.inspected.some(r => contains(r, e.source)))) {
    throw new Error("A synthesis check needs independently inspected evidence addressing its requested trace.");
  }
}

// Shared projection for a sealed independent decision, whether another synthesis is available or not.
export function projectIndependentClaimCheck(receipt: SynthesisCheckReceipt, originalSeverity: Parameters<typeof severityRank>[0], rationale = receipt.answer.answer) {
  const { request, answer, id } = receipt;
  if (request.kind !== "claim_challenge") return {};
  const claim = request.members[0]!;
  if (answer.narrowing && severityRank(answer.narrowing.severity) > severityRank(originalSeverity)) {
    throw new Error("A narrowed finding cannot increase the original severity.");
  }
  const hold: ReviewFindingHold | undefined = answer.claim_disposition === "reject" || answer.claim_disposition === "unresolved"
    ? { ...claim, disposition: answer.claim_disposition === "reject" ? "rejected" : "unresolved",
        reason: rationale + " (independent synthesis check " + id + ")" }
    : undefined;
  const narrowing: ReviewFindingNarrowing | undefined = answer.narrowing ? { ...claim, ...answer.narrowing,
    evidence: answer.evidence.map(item => ({ ...item.source, establishes: item.establishes })) } : undefined;
  return { hold, narrowing };
}

export function validatePurposeSynthesis(input: {
  decision: Decision; submissions: readonly ReviewSubmission[]; issuedDisputes: readonly ClaimRef[];
  followupHolds: readonly ReviewFindingHold[]; receipts: readonly SynthesisCheckReceipt[]; sources: SourceInventory;
  leadAnswerIds?: readonly string[];
  reopenedClaims?: readonly ClaimRef[];
}) {
  const { decision, submissions, sources } = input;
  const entries = submissions.flatMap(answer =>
    answer.answer.findings.map(claim => [key({ answer_id: answer.submission_id, finding_id: claim.finding_id }), claim] as const));
  const claims = new Map(entries);
  if (claims.size !== entries.length) throw new Error("Duplicate source finding identity in synthesis inputs.");
  const originalDisputes = new Set(input.issuedDisputes.map(key));
  const issued = new Set(originalDisputes);
  const receipts = new Map(input.receipts.map(receipt => [receipt.id, receipt]));
  if (receipts.size !== input.receipts.length) throw new Error("Duplicate synthesis check receipt identity.");
  const holds = [...input.followupHolds];
  const findingNarrowings: ReviewFindingNarrowing[] = [];
  const priorHolds = new Set(holds.map(key));
  const leadAnswerIds = new Set(input.leadAnswerIds);
  const members = (refs: readonly ClaimRef[]) => {
    const keys = refs.map(key);
    if (new Set(keys).size !== keys.length || keys.some(k => !claims.has(k))) {
      throw new Error("Synthesis must name distinct, issued claims: " + JSON.stringify(refs));
    }
    return keys;
  };
  function claimChallengeKey(request: Check) {
    const [claim] = request.members;
    if (request.members.length !== 1 || !claim || !leadAnswerIds.has(claim.answer_id)) {
      throw new Error("A synthesis claim challenge must name exactly one lead claim.");
    }
    const [claimKey] = members([claim]);
    if (originalDisputes.has(claimKey!) || priorHolds.has(claimKey!)) {
      throw new Error("A synthesis claim challenge must name an undisputed, unheld lead claim.");
    }
    return claimKey!;
  }
  const reopenedClaims = new Set((input.reopenedClaims ?? []).map(key));
  const canRecheck = (claimKey: string, receipt?: SynthesisCheckReceipt) =>
    reopenedClaims.has(claimKey) && receipt?.answer.claim_disposition === "unresolved";
  const checkedChallenges = new Map<string, SynthesisCheckReceipt>();
  for (const receipt of input.receipts) {
    if (receipt.request.kind !== "claim_challenge") continue;
    const claimKey = claimChallengeKey(receipt.request);
    if (checkedChallenges.has(claimKey) && !canRecheck(claimKey, checkedChallenges.get(claimKey)) || receipt.id !== synthesisCheckId(receipt.request)) {
      throw new Error("Duplicate or mismatched synthesis claim challenge receipt.");
    }
    validatePurposeSynthesisCheck(receipt.answer, receipt.request, sources);
    checkedChallenges.set(claimKey, receipt);
  }
  const outstandingChallenges = new Set(checkedChallenges.keys());
  function validateEvidence(refs: readonly ClaimRef[], citations: readonly z.infer<typeof evidence>[], checkIds: string[], decisive: boolean, needsEstablished = false) {
    const keys = members(refs);
    const spans = citations.map(e => e.source);
    measurePurposeCoverage(sources, [{ owner: "synthesis-evidence", regions: spans }]);
    const checks = checkIds.map(id => {
      const receipt = receipts.get(id);
      if (!receipt || !receipt.request.members.some(ref => keys.includes(key(ref))) ||
          (decisive && (receipt.answer.outcome === "inconclusive" ||
            (needsEstablished && receipt.answer.outcome !== "established") ||
            !receipt.answer.evidence.some(e => spans.some(span => contains(span, e.source)))))) {
        throw new Error("Synthesis cites an unissued, unrelated, or insufficient check: " + id);
      }
      return receipt;
    });
    if (new Set(checkIds).size !== checks.length) throw new Error("Duplicate synthesis check reference.");
    if (decisive && keys.some(k => !claims.get(k)!.source_refs.flatMap(anchor).some(a => spans.some(span => overlaps(a, span))))) {
      throw new Error("Decisive synthesis must cite exact frozen code addressing each original claim.");
    }
    return keys;
  }
  for (const dispute of decision.disputes) {
    const k = key(dispute.claim);
    const challenge = checkedChallenges.get(k);
    if (challenge && outstandingChallenges.delete(k)) {
      const disposition = { reject: "rejected", retain: "confirmed", narrow: "confirmed", unresolved: "unresolved" } as const;
      if (dispute.check_ids.length !== 1 || dispute.check_ids[0] !== challenge.id ||
          dispute.disposition !== disposition[challenge.answer.claim_disposition!]) {
        throw new Error("A synthesis claim challenge disposition must match its exact independent check.");
      }
      validateEvidence([dispute.claim], dispute.evidence, dispute.check_ids, dispute.disposition !== "unresolved");
      const { hold, narrowing } = projectIndependentClaimCheck(challenge, claims.get(k)!.severity, dispute.rationale);
      if (hold) holds.push(hold);
      if (narrowing) findingNarrowings.push(narrowing);
    } else {
      if (!issued.delete(k)) throw new Error("Synthesis resolution does not name an issued dispute: " + JSON.stringify(dispute.claim));
      validateEvidence([dispute.claim], dispute.evidence, dispute.check_ids,
        dispute.disposition !== "unresolved", dispute.disposition === "confirmed");
      if (dispute.disposition !== "confirmed") holds.push({ ...dispute.claim, disposition: dispute.disposition,
        reason: dispute.rationale });
    }
  }
  const pending = new Set<string>();
  const pendingChallenges = new Set<string>();
  for (const request of decision.checks) {
    members(request.members);
    measurePurposeCoverage(sources, [{ owner: "synthesis-check-request", regions: request.regions }]);
    if (request.kind === "claim_challenge") {
      const claimKey = claimChallengeKey(request);
      // sites-pinned: none - Test-suite reduction removed the bound test.
      if (checkedChallenges.has(claimKey) && !canRecheck(claimKey, checkedChallenges.get(claimKey)) || pendingChallenges.has(claimKey)) {
        throw new Error("Synthesis already challenged this lead claim; resolve the independent result instead.");
      }
      pendingChallenges.add(claimKey);
    }
    const id = synthesisCheckId(request);
    if (receipts.has(id) || pending.has(id)) throw new Error("Synthesis repeated an already issued check; retain the result or mark unresolved.");
    pending.add(id);
  }
  if (issued.size && !pending.size) throw new Error("Synthesis must disposition every issued dispute, including unresolved ones.");
  if (outstandingChallenges.size) throw new Error("Synthesis must disposition every independently checked claim challenge.");
  const unavailable = new Set([...holds.map(key), ...issued, ...pendingChallenges]);
  const merged = new Set<string>();
  const relationKeys = new Set<string>();
  const consolidations = [];
  const sharedCauseGroups = [];
  for (const relation of decision.relationships) {
    const decisive = relation.kind === "same_defect" || relation.kind === "shared_cause";
    const keys = validateEvidence(relation.members, relation.evidence, relation.check_ids, decisive, decisive);
    const group = JSON.stringify(keys.slice().sort());
    if (relationKeys.has(group)) throw new Error("The same findings cannot have multiple synthesis relationships.");
    relationKeys.add(group);
    if (!decisive) continue;
    if (keys.some(k => unavailable.has(k) || claims.get(k)!.kind !== "confirmed_defect")) {
      throw new Error("A merge or repair group must use confirmed, unheld defect claims.");
    }
    if (relation.kind === "same_defect") {
      if (keys.some(k => merged.has(k))) throw new Error("A source claim cannot participate in two same-defect merges.");
      keys.forEach(k => merged.add(k));
      consolidations.push({ decision_id: purposeDigest(keys.slice().sort()), decided_by: "independent purpose synthesis",
        reason: relation.rationale, sources: relation.members });
    } else {
      sharedCauseGroups.push({ sources: relation.members });
    }
  }
  return { findingHolds: holds, consolidations, sharedCauseGroups, findingNarrowings };
}

export function renderPurposeSynthesis(decision: Decision, report: QuestionAuditFindingsReport, peer: string, receipts: readonly SynthesisCheckReceipt[]) {
  const locations = (refs: readonly SourceRegion[]) => refs.map(r => r.path + ":" + r.start_line + "–" + r.end_line).join(", ");
  const verified = report.findings.flatMap(finding => [
    "### " + finding.title + " (" + finding.severity + ")", "", finding.summary, "",
    ...finding.affected_files.map(ref => "- Source: " + ref.path +
      (ref.line_start === undefined ? "" : ":" + ref.line_start + (ref.line_end === undefined || ref.line_end === ref.line_start ? "" : "-" + ref.line_end))),
    ...(finding.evidence ?? []).map(item => "- " + item),
    ...(finding.question_review_sources ?? []).flatMap(source => source.next_step ? ["- " + source.next_step] : []), "",
  ]);
  const relationships = decision.relationships.flatMap(row => [
    "### " + row.title + " (" + row.kind.replaceAll("_", " ") + ")", "", row.rationale, "", "Differences: " + row.differences, "",

    ...row.evidence.map(e => "- " + locations([e.source]) + ": " + e.establishes),
    ...row.check_ids.map(id => "- Independent check: " + (receipts.find(receipt => receipt.id === id)?.answer.answer ?? id)), "",
  ]);
  const held = (report.question_review.finding_holds ?? []).map(hold =>
    "- " + hold.disposition + " `" + hold.answer_id + " / " + hold.finding_id + "`: " + hold.reason);
  const challengeDispositions = decision.disputes.flatMap(dispute => {
    const receipt = receipts.find(item => item.request.kind === "claim_challenge" && dispute.check_ids.includes(item.id));
    if (!receipt) return [];
    const label = dispute.disposition === "confirmed" ? "retained" : dispute.disposition;
    return ["- " + label + " `" + dispute.claim.answer_id + " / " + dispute.claim.finding_id + "`: " + dispute.rationale,
      "  - Independent check `" + receipt.id + "` (source question: " + receipt.answer.outcome + "; claim: " + receipt.answer.claim_disposition + "): " + receipt.request.question + " — " + receipt.answer.answer,
      ...receipt.answer.evidence.map(e => "  - " + locations([e.source]) + ": " + e.establishes)];
  });
  const opportunities = report.question_review.findings.filter(row => row.kind === "design_opportunity")
    .flatMap(row => row.sources.map(source => "- " + source.claim + (source.next_step ? " " + source.next_step : "")));
  return [
    "## Confirmed findings", "", ...(verified.length ? verified : ["No findings confirmed.", ""]),
    ...(relationships.length ? ["## Evidence-linked relationships", "", ...relationships] : []),
    ...(opportunities.length ? ["## Design opportunities", "", ...opportunities, ""] : []),
    ...(challengeDispositions.length ? ["## Synthesis claim challenges", "", ...challengeDispositions, ""] : []),
    ...(decision.unresolved.length || held.length ? ["## Unresolved or rejected", "", ...held, ...decision.unresolved.map(item => "- " + item), ""] : []),
    ...(peer ? ["## Peer comparison", "", peer, ""] : []),
  ].join("\n");
}
