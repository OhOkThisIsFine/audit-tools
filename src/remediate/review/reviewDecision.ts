// sites-pinned: none - Test-suite reduction removed the bound test.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readOptionalJsonFile, stableStringify } from "audit-tools/shared";
import { applyReviewResolution, parseReviewResolution, REVIEW_REQUEST_SCHEMA_VERSION, type ReviewRequest } from "./reviewGate.js";

export const REVIEW_DECISION_SCHEMA_VERSION = "remediate-code-review-decision/v2";
const LEGACY_VERSION = "remediate-code-review-decision/v1";

export interface ReviewDecisionRecord {
  schema_version: typeof REVIEW_DECISION_SCHEMA_VERSION | typeof LEGACY_VERSION;
  plan_id: string;
  approved_ids: string[];
  declined: Array<{ finding_id: string; reason: string }>;
  created_at: string;
  source_sha256?: string;
}

export const LEGACY_REVIEW_RECOVERY =
  "This legacy run may have approved findings from their wording alone. Its plan and recorded history are preserved. Start a separate remediation run from the original audit findings and explicitly review the proposed work before resuming edits.";

export function reviewDecisionPath(artifactsDir: string): string {
  return join(artifactsDir, "review_decision.json");
}

/** V1 mixed manual and automatic approvals. Recover only choices backed by the consumed request and resolution. */
async function hasLegacyResolution(artifactsDir: string, record: ReviewDecisionRecord): Promise<boolean> {
  const entries = await readdir(artifactsDir);
  const requests = entries.filter(name => name === "review_request.json" || name.startsWith("review_request.json.consumed-"));
  const resolutions = entries.filter(name => name === "review_resolution.json" || name.startsWith("review_resolution.json.consumed-"));
  for (const requestName of requests) {
    const request = await readOptionalJsonFile<ReviewRequest>(join(artifactsDir, requestName));
    if (request?.schema_version !== REVIEW_REQUEST_SCHEMA_VERSION || request.plan_id !== record.plan_id) continue;
    for (const resolutionName of resolutions) {
      const response = await readOptionalJsonFile<unknown>(join(artifactsDir, resolutionName));
      if (response === undefined) continue;
      const parsed = parseReviewResolution(stableStringify(response), request);
      if (parsed.kind !== "ok") continue;
      // Older guidance omitted plan_id. Accept that format only when there is
      // one retained request and one retained response for this run; never
      // pair an unbound response across multiple review generations.
      if (parsed.resolution.plan_id === undefined && (requests.length !== 1 || resolutions.length !== 1)) continue;
      const decision = applyReviewResolution(request, parsed.resolution);
      if (stableStringify(decision.approved_ids) === stableStringify(record.approved_ids) &&
          stableStringify(decision.declined) === stableStringify(record.declined)) return true;
    }
  }
  return false;
}

export async function readReviewDecision(artifactsDir: string): Promise<ReviewDecisionRecord | undefined> {
  const record = await readOptionalJsonFile<ReviewDecisionRecord>(reviewDecisionPath(artifactsDir));
  if (record?.schema_version === REVIEW_DECISION_SCHEMA_VERSION ||
      (record?.schema_version === LEGACY_VERSION && await hasLegacyResolution(artifactsDir, record))) return record;
  return undefined;
}

export async function hasUnconfirmedLegacyReviewDecision(artifactsDir: string): Promise<boolean> {
  const record = await readOptionalJsonFile<ReviewDecisionRecord>(reviewDecisionPath(artifactsDir));
  return record?.schema_version === LEGACY_VERSION && record.approved_ids.length > 0 &&
    !await hasLegacyResolution(artifactsDir, record);
}
