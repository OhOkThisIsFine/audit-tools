// sites-pinned: tests/purpose-handoff-entry.test.mjs
// Only an evidence-preserving presentation adapter. Historical question
// assignments are not purpose receipts and cannot establish the new workflow's
// required owner coverage or independent checks.
import { join } from "node:path";
import { readAuditReadState, readOptionalJsonFile } from "audit-tools/shared";
import { errorMessage } from "../../shared/io/json.js";
import { QuestionAuditFindingsReportSchema } from "../../shared/types/questionReviewReport.js";
import { loadArtifactBundle } from "../io/artifacts.js";
import { writePurposePartial } from "../io/purposePartialPublication.js";
import { readRunSnapshotLinks, readRunSourceRoot, runSnapshotPath } from "../io/runSnapshot.js";
import { checkFileIntegrity } from "../orchestrator/fileIntegrity.js";
import { reviewSourceScope } from "../orchestrator/questionPlanning.js";
import { buildQuestionAuditFindingsReport } from "../reporting/questionReport.js";
import { renderAuditReportMarkdown } from "../reporting/synthesis.js";
import { deriveQuestionCycleUnlocked } from "./questionReviewCycle.js";
import { readQuestionReviewRunId } from "./questionReviewSession.js";
import { renderAuditCommand } from "./prompts.js";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import type { writeCurrentStep } from "./steps.js";

export async function legacyQuestionPartialStep(opts: {
  root: string;
  sourceRoot: string;
  artifactsDir: string;
  since?: string;
}): Promise<Parameters<typeof writeCurrentStep>[0]> {
  const { root, sourceRoot, artifactsDir, since } = opts;
  return withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
    const bundle = await loadArtifactBundle(artifactsDir, {});
    const plan = bundle.review_plan;
    if (!plan) throw new Error("The historical question plan changed while reopening its checkpoint.");
    const runId = await readQuestionReviewRunId(artifactsDir);
    const reason = "This checkpoint uses historical question assignments. Their receipts cannot establish the unified auditor's behavior coverage or independence requirements.";
    const materialGaps = [reason];
    const existing = QuestionAuditFindingsReportSchema.safeParse(bundle.audit_findings);
    const currentReport = existing.success && existing.data.question_review.snapshot_id === plan.snapshot_id
      ? existing.data : undefined;
    // Reuse a valid report without reminting canonical IDs. When only the
    // ledger exists, use the old projector read-only: never issue old work,
    // accept unsubmitted files, or pretend the new coverage was discharged.
    let cycle: Awaited<ReturnType<typeof deriveQuestionCycleUnlocked>> | undefined;
    let boundSource = false;
    if (runId && !currentReport) {
      try {
        const scope = reviewSourceScope(bundle, bundle.scope);
        const checks = [...new Set([...scope.allowedSourcePaths, ...scope.allowedContractPaths])];
        boundSource = Boolean(bundle.repo_manifest && await readOptionalJsonFile(runSnapshotPath(artifactsDir)) &&
          await readRunSourceRoot(root, artifactsDir) === sourceRoot &&
          (await checkFileIntegrity(sourceRoot, bundle.repo_manifest, checks)).is_clean);
        if (!boundSource) throw new Error("the preserved source snapshot cannot be verified");
        cycle = await deriveQuestionCycleUnlocked({ root, sourceRoot, artifactsDir, bundle, readOnlyRunId: runId });
      } catch (error) {
        materialGaps.push("Historical answers remain in their ledger; cannot re-project them: " + errorMessage(error));
      }
    }
    if (cycle) materialGaps.push(...cycle.pending.map(({ question }) => "Historical question still open: " + question.question_id));
    if (!currentReport && !runId) materialGaps.push("No sealed historical answer ledger is available for this checkpoint.");
    const report = QuestionAuditFindingsReportSchema.parse(currentReport ? {
      ...currentReport,
      question_review: {
        ...currentReport.question_review,
        completion: "incomplete",
        material_gaps: [...new Set([...(currentReport.question_review.material_gaps ?? []), ...materialGaps])],
      },
    } : buildQuestionAuditFindingsReport({
      plan: cycle?.effectivePlan ?? plan,
      accepted: cycle?.answers ?? [], evidence: cycle?.evidence ?? [],
      adjudications: cycle?.adjudications, consolidations: cycle?.consolidations,
      dependenciesByQuestion: cycle?.dependenciesByQuestion ?? new Map(), reopens: cycle?.reopens,
      auditRead: boundSource ? await readAuditReadState(sourceRoot, null, { excludePaths: await readRunSnapshotLinks(artifactsDir) }) : null,
      fileCoverage: cycle?.fileCoverage, materialGaps,
    }));
    const markdown = [
      renderAuditReportMarkdown(report).trimEnd(),
      "", "## Remaining evidence and review", "",
      ...(report.question_review.material_gaps ?? []).map(gap => "- " + gap), "",
    ].join("\n");
    const files = await writePurposePartial(artifactsDir, markdown, report, assertOwnership);
    const originalPlan = join(artifactsDir, "review_plan.json");
    const resume = renderAuditCommand(["next-step", "--root", root, "--artifacts-dir", artifactsDir,
      ...(since ? ["--since", since] : [])]);
    return {
      repoRoot: root, artifactsDir, runId: runId ?? null, stepKind: "purpose_review", status: "blocked",
      prompt: ["# Partial audit", reason,
        "The frozen inputs, plan, and accepted records are intact. Report the supported work and gaps in the partial report.",
        "Resume here when compatible evidence or migration support is available. A separate audit must use a new artifacts directory and the same pinned source; do not overwrite this checkpoint."].join("\n\n"),
      stopCondition: reason, allowedCommands: [resume],
      artifactPaths: { ...files, historical_plan: originalPlan },
      access: { read_paths: [files.report, files.findings, originalPlan], write_paths: [] },
      progress: { summary: "Historical question checkpoint preserved as partial", pending_packets: 0 },
    };
  });
}
