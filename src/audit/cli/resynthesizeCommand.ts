import { readOptionalReportBytes, readOwnedReportPublication, publishReportRender, resumeReportRender, withReportPublicationHold } from "../io/reportPublication.js";
import { assertNoPendingFoldReceipt } from "../io/foldReceiptPath.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
import { getArtifactsDir, getFlag } from "./args.js";
import { archiveRunDiagnostics, expectedQuestionMarkdown } from "../io/artifacts.js";
import {
  promotedAuditFindingsPath, promotedAuditReportPath,
} from "audit-tools/shared";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import { errorMessage } from "../../shared/io/json.js";
import { QuestionAuditFindingsReportSchema } from "../../shared/types/questionReviewReport.js";
import { outputJson } from "./cliHelpers.js";

/** Render only from the current promoted machine report. Never restamp or import another audit. */
export async function cmdResynthesize(argv: string[]): Promise<void> {
  const artifactsDir = getArtifactsDir(argv);
  const findingsPath = promotedAuditFindingsPath(artifactsDir);
  const inputPath = getFlag(argv, "--input") ?? findingsPath;
  try {
    await withArtifactTreeHold(artifactsDir, undefined, assertTreeOwnership =>
      withReportPublicationHold(artifactsDir, async assertDestination => {
        const assertOwnership = async () => { await assertTreeOwnership(); await assertDestination(); };
        await assertNoPendingFoldReceipt(artifactsDir);
        await resumeReportRender(artifactsDir, assertOwnership);
        const pair = await readOwnedReportPublication(artifactsDir);
        if (!pair) throw new Error("The active audit does not own a verified promoted report pair.");
        const raw = pair.findings.toString("utf8");
        const parsed = QuestionAuditFindingsReportSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) throw new Error("Only the current question-based v2 report can be regenerated. Archived reports are left unchanged.");
        if (inputPath !== findingsPath && !(await readOptionalReportBytes(inputPath))?.equals(pair.findings)) {
          throw new Error("Explicit input is not the current promoted machine report; no report was overwritten.");
        }
        const markdown = await expectedQuestionMarkdown(artifactsDir);
        if (markdown == null) throw new Error("The active audit plan and snapshot do not own the promoted report; no report was overwritten.");
        const report = parsed.data;
        const reportPath = promotedAuditReportPath(artifactsDir);
        // Newly appended feedback is both render input and preserved run evidence.
        await assertOwnership();
        const { lost } = await archiveRunDiagnostics({ artifactsDir });
        if (lost.length > 0) throw new Error("Could not preserve audit diagnostics: " + lost.join("; "));
        await publishReportRender(artifactsDir, markdown, pair, assertOwnership);
        await assertOwnership();
        outputJson({
          source: inputPath,
          findings_output: findingsPath,
          report_output: reportPath,
          finding_count: report.summary.finding_count,
          work_block_count: report.summary.work_block_count,
          contract_version: report.contract_version,
        });
      }));
  } catch (error) {
    console.error(`resynthesize: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
