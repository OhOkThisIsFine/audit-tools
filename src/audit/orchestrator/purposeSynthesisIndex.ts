// sites-pinned: none - Test-suite reduction removed the bound test.
import type { ReviewSubmission } from "../../shared/types/reviewQuestion.js";
import type { PurposeCoverage, SourceRegion } from "./purposeCoverage.js";

interface SynthesisVerification {
  path: string;
  decisions: readonly {
    claim_id: string;
    disposition: string;
    reason: string;
    source_refs: readonly SourceRegion[];
  }[];
}

interface SynthesisLens {
  id: string;
  purpose: string;
  distinct_contribution: string;
  submission: ReviewSubmission;
  leadPath: string;
  challenge?: { path: string; disputed_claims: readonly string[] };
  followup?: { path: string; unresolved: readonly string[]; submission?: ReviewSubmission };
  verification?: SynthesisVerification;
  challengeCandidate?: { submission: ReviewSubmission; verification: SynthesisVerification };
}

function indexSubmission(submission: ReviewSubmission) {
  return {
    answer_id: submission.submission_id,
    outcome: submission.answer.outcome,
    limitations: submission.limitations,
    findings: submission.answer.findings.map(finding => ({
      finding_id: finding.finding_id,
      kind: finding.kind,
      severity: finding.severity,
      confidence: finding.confidence,
      claim: finding.claim,
      consequence: finding.consequence,
      source_refs: finding.source_refs.map(({ path, start_line, end_line }) => ({ path, start_line, end_line })),
    })),
  };
}

/** Index every accepted claim; the complete bound role outputs remain the evidence. */
export function buildPurposeSynthesisIndex(input: {
  snapshot: string;
  goal: string;
  lenses: readonly SynthesisLens[];
  peer?: { comparison: string; path: string };
  supplemental?: readonly { owner: string; path: string; unresolved: readonly string[];
    submission: ReviewSubmission | undefined; verification?: SynthesisVerification; decision?: string; inspected?: SourceRegion[] }[];
  coverage: Pick<PurposeCoverage, "total_lines" | "covered_lines" | "total_bytes" | "covered_bytes" | "uncovered">;
}) {
  const { total_lines, covered_lines, total_bytes, covered_bytes, uncovered } = input.coverage;
  const lenses = input.lenses.map(({ id, purpose, distinct_contribution, submission, leadPath, challenge, followup, verification, challengeCandidate }) => ({
    id,
    purpose,
    distinct_contribution,
    ...indexSubmission(submission),
    lead: { path: leadPath },
    ...(challenge === undefined ? {} : { challenge }),
    ...(followup === undefined ? {} : {
      followup: {
        path: followup.path,
        unresolved: followup.unresolved,
        ...(followup.submission === undefined ? {} : indexSubmission(followup.submission)),
      },
    }),
    ...(verification === undefined ? {} : { verification }),
    ...(challengeCandidate === undefined ? {} : {
      challenge_candidate: { ...indexSubmission(challengeCandidate.submission), verification: challengeCandidate.verification },
    }),
  }));
  const optionalContextPaths = [...new Set([
    ...input.lenses.flatMap(lens => [
      lens.leadPath, ...(lens.challenge ? [lens.challenge.path] : []),
      ...(lens.followup ? [lens.followup.path] : []),
      ...(lens.verification ? [lens.verification.path] : []),
      ...(lens.challengeCandidate ? [lens.challengeCandidate.verification.path] : []),
    ]),
    ...(input.peer ? [input.peer.path] : []),
    ...(input.supplemental?.flatMap(item => [item.path, ...(item.verification ? [item.verification.path] : [])]) ?? []),
  ])];
  return {
    index: {
      snapshot: input.snapshot,
      goal: input.goal,
      coverage: { total_lines, covered_lines, total_bytes, covered_bytes, uncovered },
      lenses,
      ...(input.supplemental?.length ? { supplemental: input.supplemental.map(({submission, ...item}) =>
        ({ ...item, ...(submission ? indexSubmission(submission) : {}) })) } : {}),
      ...(input.peer ? { peer: input.peer } : {}),
    },
    optionalContextPaths,
  };
}
