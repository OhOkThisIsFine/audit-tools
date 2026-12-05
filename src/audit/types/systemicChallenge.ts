// sites-pinned: none - Test-suite reduction removed the bound test.
import type { Finding } from "../types.js";
import type { Ceiling, SystemicDecision, SystemicCheckResult } from "audit-tools/shared";
import type { AggregateMetricsDigest } from "../systemic/metricsDigestTypes.js";
import type { SystemicCoveredThemes } from "../systemic/coveredThemes.js";

/** Discovery fixes the set of checkable disagreements; accepted checks consume it. */
export interface SystemicDecisionReview extends SystemicDecision {
  active_check_id?: string;
  history: SystemicCheckResult[];
}

export interface SystemicChallengeRound {
  round: number;
  new_finding_ids: string[];
  phase?: "discover" | "challenge";
}

export interface SystemicChallengeRegister {
  generated_at: string;
  /** The decomposition target — `"systemic_challenge"` at this layer. */
  target: "systemic_challenge";
  /**
   * The ceiling authorized at `intent_checkpoint` — echoed so the register is
   * self-describing about the depth that produced it.
   */
  ceiling: Ceiling;
  /**
   * `"omitted"` when the ceiling did not request the systemic layer (shallow — the
   * default) — the register is written empty so the obligation is satisfied without
   * a host turn (mirrors the charter-extraction / clarification omit).
   */
  status?: "omitted";
  /**
   * The language-neutral aggregate-metrics digest fed to the adversary as NECESSARY
   * supporting evidence — explicitly NOT sufficient alone (the adversary reasons
   * from the whole picture, not the counts). Absent on an omitted register.
   */
  metrics?: AggregateMetricsDigest;
  /** Accepted discovery and challenge waves, in order. */
  rounds: SystemicChallengeRound[];
  /** Accepted round-bound hashes prevent replay after an interrupted fold. */
  folded_submission_hashes?: string[];
  /** True only when the agenda has no unresolved decisions. */
  converged: boolean;
  /** Why an executed loop ended. Absent on open/omitted or older registers. */
  stop_reason?: "converged" | "unresolved" | "round_ceiling" | "host_forced";
  /**
   * What the banked improvements already cover, summarized — the variation bar's
   * factual half, handed to the next round so it can name the axis it departs
   * on. Absent on an omitted register (nothing was ever banked).
   */
  covered_themes?: SystemicCoveredThemes;
  /**
   * The PREMISE this loop is running against: a digest of the upstream artifacts
   * (charter register / conceptual adjudication / intent checkpoint / repo
   * manifest — the same four the dependency map names) as they stood when the
   * loop opened.
   *
   * It binds the loop to its premise rather than to the artifacts directory. A
   * re-emission within a run sees the same token and carries its rounds forward;
   * a run whose premise differs starts a FRESH loop, so a round counter and a
   * banked set cannot silently carry across runs — the LEAD the re-dogfood
   * recorded (round 10, 11 improvements, none of them this run's).
   */
  round_token?: string;
  discovery_summary?: string;
  decisions?: SystemicDecisionReview[];
  host_stop_reason?: string;
  /** Every distinct improvement finding surfaced, carrying its TRUE lens. */
  findings: Finding[];
  /** Gate/assembly notes (e.g. a round dropped an ungrounded finding) — surfaced. */
  validation_issues: string[];
}

/** Older registers used the convergence flag to record termination. */
export function systemicChallengeEnded(register: SystemicChallengeRegister | undefined): boolean {
  return register !== undefined &&
    (register.status === "omitted" || register.stop_reason !== undefined || register.converged);
}
