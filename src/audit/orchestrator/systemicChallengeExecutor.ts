// sites-pinned: none - Test-suite reduction removed the bound test.
import type { ArtifactBundle } from "../io/artifacts.js";
import type { ExecutorRunResult } from "./executorResult.js";
import type {
  SystemicChallengeRegister,
  SystemicDecisionReview,
} from "../types/systemicChallenge.js";
import type {
  Ceiling,
  SystemicChallengeSubmission,
} from "audit-tools/shared";
import {
  hashContent,
  repoPathUniverse,
  stableStringify,
  systemicChallengeSchema,
  systemicTextKey,
} from "audit-tools/shared";
import type { ZodTypeAny } from "zod";
import { hashArtifactValue } from "../../shared/artifactFreshness.js";
import { resolveCharterCeiling, ceilingRequestsCharters } from "./charterExtractionExecutor.js";
import {
  adversaryFileMapContext,
  renderSecondOrderAdversaryPrompt,
} from "../systemic/secondOrderAdversaryPrompt.js";
import { aggregateMetricsDigest } from "../systemic/aggregateMetricsDigest.js";
import { foldChallengeRound } from "../systemic/systemicChallengeLoop.js";
import { summarizeCoveredThemes } from "../systemic/coveredThemes.js";

/**
 * The PREMISE token: a digest of the upstream artifacts the loop reasons over,
 * as they stand this run — the same four `systemic_challenge.json` depends on.
 *
 * This is what binds a loop to its premise. Rounds and banked findings carry
 * forward WITHIN a run (that is the loop), and a re-emission of an unchanged
 * premise reproduces this token byte-for-byte; a run whose premise differs —
 * a different repository, a re-audit after the charter layer changed — starts a
 * FRESH loop. Without it, the register's `rounds` and `findings` persisted in
 * the artifacts dir and the next run opened at "round 10" with 11 improvements
 * it never surfaced (re-dogfood 2026-07-21).
 *
 * Derived from CONTENT under each artifact's own canonical hash — the same
 * non-semantic stripping the metadata manifest uses — so provenance stamps
 * (`generated_at`) and key order cannot mint a new run.
 */
export function systemicPremiseToken(bundle: ArtifactBundle): string {
  // The adjudication is projected here rather than hashed as it stands: the
  // metadata manifest's non-semantic table does not strip `generated_at` for
  // `conceptual_review_adjudication.json`, so an identical adjudication
  // re-emitted with a fresh stamp would hash differently and open a FRESH loop
  // — exactly the churn this token exists to prevent. The projection is
  // built from the fields that carry meaning, so a field added to the interface
  // and not named here is dropped rather than silently made semantic.
  const adjudication = bundle.conceptual_review_adjudication;
  const semanticAdjudication = adjudication
    ? {
        schema_version: adjudication.schema_version,
        round_id: adjudication.round_id,
        contributors: adjudication.contributors,
        candidate_dispositions: adjudication.candidate_dispositions,
        final_finding_shares: adjudication.final_finding_shares,
        candidate_disposition_breakdown:
          adjudication.candidate_disposition_breakdown,
        candidate_verification_status_breakdown:
          adjudication.candidate_verification_status_breakdown,
      }
    : adjudication;
  const premise: ReadonlyArray<[artifact: string, payload: unknown]> = [
    ["charter_register.json", bundle.charter_register],
    ["conceptual_review_adjudication.json", semanticAdjudication],
    ["intent_checkpoint.json", bundle.intent_checkpoint],
    ["repo_manifest.json", bundle.repo_manifest],
  ];
  const parts = premise.map(([artifact, payload]) =>
    payload === undefined || payload === null
      ? `${artifact}:absent`
      : `${artifact}:${hashArtifactValue(artifact, payload)}`,
  );
  return hashContent(stableStringify(parts), { length: 12 });
}

/**
 * The systemic submission contract bound to THIS run's repository manifest. The
 * fold's gate and its apply path both read it, so they cannot disagree. The lens
 * selection is deliberately NOT bound here: a finding keeps its TRUE lens, as the
 * design-review lanes have since 7a624e00 (owner decision, 2026-11-05) — the
 * selection is the round's focus, stated in its prompt, never an admission filter.
 */
export function systemicChallengeSchemaForBundle(bundle: ArtifactBundle): ZodTypeAny {
  const prior = currentSystemicRegister(bundle);
  return systemicChallengeSchema(repoPathUniverse(bundle.repo_manifest)).superRefine(
    (submission: SystemicChallengeSubmission, ctx) => {
      const issue = systemicProgressIssue(prior, submission);
      if (issue) ctx.addIssue({ code: "custom", message: issue });
    },
  );
}

/** Pending review identity includes the actual carried evidence; it never resets loop history. */
export function systemicReviewInputRevision(bundle: ArtifactBundle): string {
  const register = bundle.systemic_challenge;
  return hashContent(stableStringify({
    premise: systemicPremiseToken(bundle),
    prompt: renderSecondOrderAdversaryPrompt({
      round: (bundle.systemic_challenge?.rounds.length ?? 0) + 1,
      metrics: aggregateMetricsDigest(bundle),
      submissionPath: "<tool-owned-submission>",
      evidencePaths: [],
      bundle,
    }),
    // Bind lookup evidence even when compacted out of the prompt.
    reference: register?.decisions !== undefined
      ? hashArtifactValue("systemic_challenge.json", register)
      : adversaryFileMapContext(bundle).contextFiles.map((file) => [file.filename, file.text]),
  }));
}

function omittedRegister(ceiling: Ceiling, generated_at: string): SystemicChallengeRegister {
  return {
    generated_at,
    target: "systemic_challenge",
    ceiling,
    status: "omitted",
    rounds: [],
    converged: false,
    findings: [],
    validation_issues: [],
  };
}

function currentSystemicRegister(bundle: ArtifactBundle): SystemicChallengeRegister | undefined {
  const carried = bundle.systemic_challenge;
  return carried?.round_token === undefined || carried.round_token === systemicPremiseToken(bundle)
    ? carried
    : undefined;
}

/** Refuse invalid transitions before committing a staged answer. */
function systemicProgressIssue(
  prior: SystemicChallengeRegister | undefined,
  submission: SystemicChallengeSubmission,
): string | undefined {
  if (prior?.stop_reason || prior?.converged) return "The systemic challenge has already ended.";
  const agenda = prior?.decisions;
  if (!agenda) {
    return submission.phase === "discover" ? undefined : "Submit discovery before challenge results.";
  }
  if (submission.phase !== "challenge") return "The discovery agenda is already fixed; answer its pending checks.";
  const pending = agenda.filter((d) => d.active_check_id !== undefined);
  const byDecision = new Map(submission.results.map((r) => [r.decision_id, r]));
  if (byDecision.size !== submission.results.length) return "Answer each pending decision at most once.";
  const mismatch = submission.results.find((r) => !pending.some((d) => d.id === r.decision_id));
  if (mismatch) return `Decision ${mismatch.decision_id} is not open for review.`;
  for (const decision of pending) {
    const result = byDecision.get(decision.id);
    if (!result) {
      if (submission.stop) continue;
      return `Return a result for pending decision ${decision.id}, check ${decision.active_check_id}.`;
    }
    if (result.check_id !== decision.active_check_id) {
      return `Decision ${decision.id} expects check ${decision.active_check_id}, not ${result.check_id}.`;
    }
    const conclusion = systemicTextKey(result.conclusion);
    const focus = result.next_focus === undefined ? undefined : systemicTextKey(result.next_focus);
    if (result.outcome === "narrowed" &&
        (conclusion === systemicTextKey(decision.recommendation) ||
         decision.history.some((r) => systemicTextKey(r.conclusion) === conclusion) ||
         (decision.history.length > 0 && result.evidence.every((item) =>
           decision.history.some((r) => r.evidence.some((seen) => systemicTextKey(seen) === systemicTextKey(item))))))) {
      return `Decision ${decision.id} did not narrow on new evidence. Record the remaining question as unresolved if there is no progress.`;
    }
    if (result.outcome === "narrowed" && (focus === systemicTextKey(decision.question) ||
        decision.history.some((r) => r.next_focus && systemicTextKey(r.next_focus) === focus))) {
      return `Decision ${decision.id} needs a narrower, unrepeated next focus.`;
    }
    if (result.outcome === "narrowed" && (
      !decision.checks.some((c) => c.id === result.next_check_id) ||
      result.next_check_id === result.check_id ||
      decision.history.some((r) => r.check_id === result.next_check_id)
    )) {
      return `Decision ${decision.id} needs an unused check from the discovery agenda. If no such check can change it, record it as unresolved.`;
    }
  }
  return undefined;
}

function advanceDecisions(
  prior: SystemicDecisionReview[] | undefined,
  submission: SystemicChallengeSubmission,
): SystemicDecisionReview[] {
  if (submission.phase === "discover") {
    return submission.agenda.map((d) => ({ ...d, active_check_id: d.checks[0]!.id, history: [] }));
  }
  const results = new Map(submission.results.map((r) => [r.decision_id, r]));
  return (prior ?? []).map((decision) => {
    const result = results.get(decision.id);
    return result
      ? {
          ...decision,
          active_check_id: result.outcome === "narrowed" ? result.next_check_id : undefined,
          history: [...decision.history, result],
        }
      : decision;
  });
}

export function runSystemicChallengeExecutor(
  bundle: ArtifactBundle,
  submission?: SystemicChallengeSubmission,
  submissionHash?: string,
): ExecutorRunResult {
  const ceiling = resolveCharterCeiling(bundle.intent_checkpoint);
  const generated_at = new Date().toISOString();
  const result = (register: SystemicChallengeRegister, progress_summary: string): ExecutorRunResult => ({
    updated: { ...bundle, systemic_challenge: register },
    artifacts_written: ["systemic_challenge.json"],
    progress_summary,
  });

  if (!ceilingRequestsCharters(ceiling)) {
    return result(omittedRegister(ceiling, generated_at), "Systemic challenge omitted at this review depth.");
  }
  const prior = currentSystemicRegister(bundle);
  if (submission && submissionHash && prior?.folded_submission_hashes?.includes(submissionHash)) {
    return result(prior, "Systemic challenge: already accepted this submission; no checks consumed.");
  }

  const register: SystemicChallengeRegister = {
    target: "systemic_challenge",
    rounds: [],
    findings: [],
    converged: false,
    validation_issues: [],
    ...prior,
    generated_at,
    ceiling,
    metrics: aggregateMetricsDigest(bundle),
    round_token: systemicPremiseToken(bundle),
  };
  if (prior?.status === "omitted") delete register.status;
  if (!submission) {
    return result(register, prior?.stop_reason
      ? `Systemic challenge stays ended (${prior.stop_reason}).`
      : prior?.decisions ? "Systemic challenge awaits the selected evidence checks."
        : "Systemic challenge awaits independent design discovery.");
  }
  // The executor is also callable outside the staged host gate.
  const validated = systemicChallengeSchemaForBundle(bundle).parse(submission) as SystemicChallengeSubmission;
  const round = register.rounds.length + 1;
  const folded = foldChallengeRound({
    prior: register.findings,
    submitted: validated.findings,
    round,
    goalGraph: laneGoalGraphUnion(bundle),
    repoManifest: bundle.repo_manifest,
  });
  register.rounds = [...register.rounds, { round, phase: validated.phase, new_finding_ids: folded.new_finding_ids }];
  if (submissionHash) register.folded_submission_hashes = [...(register.folded_submission_hashes ?? []), submissionHash];
  register.findings = folded.findings;
  register.covered_themes = summarizeCoveredThemes(folded.findings);
  register.validation_issues = [...register.validation_issues, ...folded.validation_issues];
  if (validated.phase === "discover") register.discovery_summary = validated.discovery_summary;
  register.decisions = advanceDecisions(register.decisions, validated);

  const pending = register.decisions.filter((d) => d.active_check_id !== undefined).length;
  const unresolved = register.decisions.filter((d) => d.history.at(-1)?.outcome === "unresolved").length;
  if (validated.stop) {
    register.stop_reason = "host_forced";
    register.host_stop_reason = validated.stop.reason;
  } else if (pending === 0) {
    register.stop_reason = unresolved === 0 ? "converged" : "unresolved";
    register.converged = unresolved === 0;
  }
  return result(register,
    `Systemic challenge ${validated.phase}: ${folded.new_finding_ids.length} new improvement(s); ` +
    (validated.stop ? `stopped: ${validated.stop.reason}`
      : pending > 0 ? `${pending} decision(s) have a specific check remaining.`
        : unresolved > 0 ? `agenda exhausted with ${unresolved} unresolved decision(s).`
          : "agenda resolved."));
}

/**
 * The blast-radius substrate for systemic findings: the three lane goal DAGs
 * UNIONED with lane-prefixed ids (`<kind>:<node_id>`), so a node reach is read on
 * the graph that carries it and ids never collide across lanes. `undefined` when
 * no charter register exists (blast falls back to the intrinsic tier).
 */
function laneGoalGraphUnion(
  bundle: ArtifactBundle,
): { nodes: { node_id: string; premise_height: number; statement: string }[]; edges: { from: string; to: string }[] } | undefined {
  const lanes = bundle.charter_register?.lanes;
  if (!lanes || lanes.length === 0) return undefined;
  return {
    nodes: lanes.flatMap((lane) =>
      lane.nodes.map((n) => ({ node_id: `${lane.kind}:${n.node_id}`, premise_height: n.premise_height, statement: n.purpose })),
    ),
    edges: lanes.flatMap((lane) =>
      lane.edges.map((e) => ({ from: `${lane.kind}:${e.from}`, to: `${lane.kind}:${e.to}` })),
    ),
  };
}
