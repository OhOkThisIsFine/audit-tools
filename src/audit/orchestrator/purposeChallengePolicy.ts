// sites-pinned: tests/purpose-challenge-policy.test.mjs, tests/purpose-handoff-entry.test.mjs
import type { IntentCheckpoint } from "../../shared/types/intentCheckpoint.js";

/** Legacy values are interpreted at intake; execution only uses commitments. */
export type PurposeChallengeMode = "selective" | "full" | "none";
export function resolvePurposeReviewRequirements(checkpoint?: IntentCheckpoint, legacy?: PurposeChallengeMode) {
  const requested = checkpoint?.audit_review;
  const independent = requested?.independently_review_plan_and_primaries === true || legacy === "full";
  const optionalChallenge = requested?.skip_optional_challenges !== true && legacy !== "none";
  return {
    independent,
    optionalChallenge,
    coverage: requested?.coverage ?? "material",
    questions: requested?.questions ?? [],
    focused: checkpoint?.purpose_audit_scope === "focused",
    mode: independent ? "full" : optionalChallenge ? "selective" : "none",
  } as const;
}
