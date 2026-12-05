// sites-pinned: none - Test-suite reduction removed the bound test.
import { stableStringify } from "audit-tools/shared";
import { errorMessage } from "../../shared/io/json.js";
import { ExecutableChangePlanSchema } from "../../shared/types/executionPlan.js";
import { hasUnconfirmedLegacyReviewDecision, LEGACY_REVIEW_RECOVERY } from "../review/reviewDecision.js";
import type { RemediationState } from "../state/store.js";
import { executionPlanRevision, readApprovedExecutionPlan, readPendingReplan, resolvePlanCounterexamples } from "./executionPlan.js";

/** A recoverable authority failure; it never invalidates or deletes accepted evidence. */
export class RemediationPlanAuthorityError extends Error {
  readonly code = "plan_repair_required" as const;
  constructor(message: string) {
    super(message);
    this.name = "RemediationPlanAuthorityError";
  }
}

/** The immutable reviewed record, not a runtime-supplied digest, grants work and closing. */
export async function assertApprovedRuntimePlan(artifactsDir: string, state: RemediationState) {
  let pending: Awaited<ReturnType<typeof readPendingReplan>>;
  try { pending = await readPendingReplan(artifactsDir); }
  catch (error) {
    throw new RemediationPlanAuthorityError(`The pending replan marker cannot be verified: ${errorMessage(error)}`);
  }
  if (pending) throw new RemediationPlanAuthorityError(
    "A same-source replacement is pending. Resume revision and approval before dispatch, acceptance or closing.",
  );
  return verifyPersistedRuntimePlan(artifactsDir, state);
}

/** Exact readback for next-step's activation recovery; this does not grant execution. */
export async function verifyPersistedRuntimePlan(artifactsDir: string, state: RemediationState) {
  try {
    if (await hasUnconfirmedLegacyReviewDecision(artifactsDir)) {
      throw new RemediationPlanAuthorityError(LEGACY_REVIEW_RECOVERY);
    }
    const approved = await readApprovedExecutionPlan(artifactsDir);
    const plan = state.plan;
    if (!approved || !plan) throw new RemediationPlanAuthorityError(
      "No current independently approved executable plan exists. Restore or renew the reviewed authority before continuing.",
    );
    const semantic = ExecutableChangePlanSchema.strip().parse(plan);
    const { history } = approved;
    const { counterexamples, issues } = resolvePlanCounterexamples(semantic, history.counterexamples);
    if (approved.canonical.revision_sha256 !== plan.review_revision_sha256 ||
        executionPlanRevision(semantic, approved.canonical.source_sha256, approved.canonical.context_files) !== approved.canonical.revision_sha256 ||
        stableStringify(plan.findings) !== stableStringify(approved.source.findings) ||
        stableStringify(plan.request ?? null) !== stableStringify(approved.source.request ?? null) ||
        stableStringify(plan.audit_read ?? null) !== stableStringify(approved.source.audit_read) ||
        stableStringify(plan.review_counterexamples ?? []) !== stableStringify(counterexamples)) {
      throw new RemediationPlanAuthorityError(
        "The runtime plan or source provenance does not match the current independently approved revision. Restore the reviewed plan or submit and review the change before dispatch, acceptance or closing.",
      );
    }
    if (issues.length) throw new RemediationPlanAuthorityError(
      `Reviewed counterexample evidence is inconsistent. Submit a corrected plan for fresh review: ${issues.join(" ")}`,
    );
    return approved;
  } catch (error) {
    if (error instanceof RemediationPlanAuthorityError) throw error;
    throw new RemediationPlanAuthorityError(
      `The current reviewed plan authority cannot be verified: ${errorMessage(error)}`,
    );
  }
}

// sites-pinned: none - Test-suite reduction removed the bound test.
/** Accepted changes explain context drift for both revision authoring and fresh host dispatch. */
export function acceptedExecutionContext(state: Pick<RemediationState, "plan" | "items" | "wave_simplifications">) {
  const accepted = (state.plan?.units ?? []).flatMap(unit => {
    const item = state.items?.[unit.id];
    return item?.host_landed_commit ? [{ allowed_files: [...unit.allowed_files], landed_commit: item.host_landed_commit }] : [];
  });
  for (const wave of state.wave_simplifications ?? []) {
    if (wave.response?.disposition === "applied" && wave.applied_files) accepted.push({
      landed_commit: wave.response.commit, allowed_files: wave.applied_files,
    });
  }
  return accepted;
}
