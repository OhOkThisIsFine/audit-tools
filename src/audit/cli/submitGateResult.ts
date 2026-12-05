// sites-pinned: none - Test-suite reduction removed the bound test.
import { ClarificationAnswersSubmissionSchema, writeJsonFile } from "audit-tools/shared";
import { GATE_LANES, laneSubmissionPath } from "./laneSubmissions.js";
import { laneSubmissionValidator, parseSubmissionArrayItems, unwrapSubmissionArray } from "./laneValidators.js";
import { decodeAuditReviewSubmission, ReviewUnavailableError } from "./reviewSubmission.js";
import { loadArtifactBundle } from "../io/artifacts.js";
import { deriveIntentEquivalenceStatus, validateIntentVerdictBinding, type IntentEquivalenceVerdictSubmission } from "../orchestrator/intentEquivalenceExecutor.js";
import { refuseUnaskedRequestIds } from "../orchestrator/charterClarificationExecutor.js";
import { charterClarificationOmits } from "../orchestrator/obligationPolicy.js";
import { designReviewInputRevision } from "../orchestrator/designReviewProjection.js";
import { SubmittedDesignFindingSchema } from "../types/conceptualAdjudication.js";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import { errorMessage } from "../../shared/io/json.js";

/** Lanes with complete admission checks; other lanes retain their existing routes. */
export const SUPPORTED_GATE_SUBMISSIONS = [GATE_LANES.synthesis_narrative, GATE_LANES.critical_flow_fallback, GATE_LANES.intent_equivalence, GATE_LANES.edge_reasoning, GATE_LANES.charter_clarification, GATE_LANES.design_review_contract] as const;

export async function contractReviewAdmission(artifactsDir: string, raw: unknown) {
  const lane = GATE_LANES.design_review_contract;
  let decoded;
    try {
      decoded = await decodeAuditReviewSubmission(artifactsDir, lane, raw,
        async () => designReviewInputRevision(await loadArtifactBundle(artifactsDir)));
    } catch (error) {
      if (!(error instanceof ReviewUnavailableError)) throw error;
      return { written: false, issues: [{ code: "review_unavailable", message: error.message }] };
    }
    if (!decoded.ok) return { written: false, issues: [{ code: decoded.code, message: decoded.issue }] };
    const unwrapped = unwrapSubmissionArray(decoded.result);
    const parsed = unwrapped.ok ? parseSubmissionArrayItems(unwrapped.array, SubmittedDesignFindingSchema) : unwrapped;
    if (!parsed.ok) return { written: false, issues: [{ code: "submission_contract_invalid", message: parsed.reason }] };
    return { written: true, issues: [] };
}

async function submitContractReview(artifactsDir: string, raw: unknown) {
  const lane = GATE_LANES.design_review_contract;
  return withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
    const admitted = await contractReviewAdmission(artifactsDir, raw);
    if (!admitted.written) return admitted;
    // Store the full envelope unchanged. Consumption rechecks the binding and
    // live inputs and owns normalization, grounding and workflow advancement.
    const path = laneSubmissionPath(artifactsDir, lane);
    await assertOwnership();
    await writeJsonFile(path, raw);
    return { written: true, path, issues: [] };
  });
}

export async function submitGateResult(params: { artifactsDir: string; lane: string; source: string }) {
  if (!SUPPORTED_GATE_SUBMISSIONS.some(lane => lane === params.lane)) {
    return { written: false, issues: [{ code: "unsupported_lane", message: `Only ${SUPPORTED_GATE_SUBMISSIONS.join(", ")} gate submissions are supported.` }] };
  }
  let value: unknown;
  try { value = JSON.parse(params.source); }
  catch { return { written: false, issues: [{ code: "invalid_json", message: "Gate result must be valid JSON." }] }; }
  if (params.lane === GATE_LANES.design_review_contract) return submitContractReview(params.artifactsDir, value);
  const validate = laneSubmissionValidator(params.lane, { repoFiles: new Set() });
  if (!validate) throw new Error(`No submission validator for ${params.lane}`);
  const issue = validate(value);
  if (issue) return { written: false, issues: [issue] };
  return withArtifactTreeHold(params.artifactsDir, undefined, async assertOwnership => {
    if (params.lane === GATE_LANES.charter_clarification) {
      const issue = await charterClarificationAdmission(params.artifactsDir, value);
      if (issue) return { written: false, issues: [issue] };
    }
    if (params.lane === GATE_LANES.intent_equivalence) {
      const status = deriveIntentEquivalenceStatus(await loadArtifactBundle(params.artifactsDir));
      const issue = validateIntentVerdictBinding(status, value as IntentEquivalenceVerdictSubmission);
      if (issue) return { written: false, issues: [issue] };
    }
    const path = laneSubmissionPath(params.artifactsDir, params.lane);
    await assertOwnership();
    await writeJsonFile(path, value);
    return { written: true, path, issues: [] };
  });
}

export async function charterClarificationAdmission(artifactsDir: string, value: unknown) {
  const bundle = await loadArtifactBundle(artifactsDir);
  const register = bundle.charter_clarification;
  if (charterClarificationOmits(bundle) || !bundle.charter_register || bundle.charter_register.status === "omitted" ||
      !register || register.status === "omitted" || !register.asked.some(question => question.answer === undefined)) {
    return { code: "charter_clarification_not_pending", message: "No interactive charter clarification is pending; obtain the current clarification step." };
  }
  try {
    refuseUnaskedRequestIds(ClarificationAnswersSubmissionSchema.parse(value), register.asked);
    return null;
  } catch (error) {
    return { code: "invalid_charter_clarification", message: errorMessage(error) };
  }
}
