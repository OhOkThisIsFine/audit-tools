// sites-pinned: none - Test-suite reduction removed the bound test.
import { compareCodeUnits, hashContent, stableStringify } from "audit-tools/shared";
import type { ArtifactBundle } from "../io/artifacts.js";
import type { AuditScopeManifest } from "../types/auditScope.js";
import type { ExecutorRunResult } from "./executorResult.js";
import { buildReviewQuestionPlan } from "./questionPlanning.js";
import { reviewSourceScope } from "./reviewSourceScope.js";
import { buildLineIndexForPaths } from "../cli/lineIndex.js";
import { isCustomLensConfirmationCurrent } from "../../shared/types/intentCheckpoint.js";

/**
 * The manifest is read from the run's frozen source before planning. Ignore
 * generated-at timestamps; the pin includes source bytes and index membership.
 * Question revision IDs separately describe what a particular answer depends on.
 */
export async function buildQuestionPlanArtifacts(
  bundle: ArtifactBundle,
  scope: AuditScopeManifest,
  frozenRoot: string,
): Promise<ExecutorRunResult> {
  const manifest = bundle.repo_manifest;
  if (!manifest) throw new Error("Question planning requires the frozen repository manifest");
  const source = manifest.files.map(({ path, hash, size_bytes }) => [path, hash ?? null, size_bytes] as const)
    .sort(([left], [right]) => compareCodeUnits(left, right));
  const snapshotId = hashContent(stableStringify({ source, index: manifest.scope_index_key ?? null }));
  const { intent_checkpoint: intent } = bundle;
  const custom = intent?.lens_selection?.custom;
  const selected = new Set(intent?.lens_selection?.include ?? []);
  const paths = custom && isCustomLensConfirmationCurrent(custom.answered_at, intent?.confirmed_at)
    ? custom.definitions.filter(definition => selected.has(definition.lens))
      .flatMap(definition => definition.questions.flatMap(question =>
        question.source_refs.filter(ref => ref.start_line !== undefined).map(ref => ref.path)))
    : [];
  const sourceStatus = paths.length === 0 ? undefined : reviewSourceScope(bundle, scope).sourceStatus;
  const allowedPaths = paths.filter(path => sourceStatus?.(path) === undefined);
  const declaredLineCounts = allowedPaths.length === 0 ? {}
    : await buildLineIndexForPaths(frozenRoot, allowedPaths);
  const review_plan = buildReviewQuestionPlan(bundle, { snapshotId, scope, declaredLineCounts });
  return {
    updated: { ...bundle, scope, review_plan },
    artifacts_written: ["scope.json", "review_plan.json"],
    progress_summary: `Planned ${review_plan.questions.length} review questions; ${review_plan.omissions.length} scope items need an explanation in the report.`,
  };
}
