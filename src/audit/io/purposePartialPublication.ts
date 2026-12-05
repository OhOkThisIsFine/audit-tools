// sites-pinned: tests/purpose-handoff-entry.test.mjs
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hashContent } from "../../shared/hash.js";
import { readOptionalJsonFile, writeJsonFile, writeTextFile } from "../../shared/io/json.js";
import type { AssertLockOwnership } from "../../shared/io/fileLock.js";
import { QuestionAuditFindingsReportSchema, type QuestionAuditFindingsReport } from "../../shared/types/questionReviewReport.js";

function names(artifactsDir: string) {
  const purpose = join(artifactsDir, "purpose-review");
  return {
    report: join(purpose, "partial-report.md"),
    findings: join(purpose, "partial-findings.json"),
    receipt: join(purpose, "partial-publication.json"),
  };
}

export async function writePurposePartial(
  artifactsDir: string, markdown: string, findings: QuestionAuditFindingsReport, assertOwnership: AssertLockOwnership,
): Promise<{ report: string; findings: string }> {
  if (findings.question_review.completion !== "incomplete") throw new Error("A partial publication requires an incomplete report.");
  const paths = names(artifactsDir);
  await assertOwnership();
  await writeTextFile(paths.report, markdown);
  await assertOwnership();
  await writeJsonFile(paths.findings, findings);
  const content = await readFile(paths.findings);
  await assertOwnership();
  await writeJsonFile(paths.receipt, { version: 1, markdown: hashContent(markdown), findings: hashContent(content) });
  await readPurposePartial(artifactsDir);
  return { report: paths.report, findings: paths.findings };
}

/** A step's old paths cannot prove that the Markdown and JSON still match. */
export async function readPurposePartial(artifactsDir: string): Promise<QuestionAuditFindingsReport> {
  const paths = names(artifactsDir);
  const receipt = await readOptionalJsonFile<{ version: number; markdown: string; findings: string }>(paths.receipt);
  const [markdown, findings] = await Promise.all([readFile(paths.report), readFile(paths.findings)]);
  if (receipt?.version !== 1 || receipt.markdown !== hashContent(markdown) || receipt.findings !== hashContent(findings) ||
      JSON.stringify(receipt) !== JSON.stringify(await readOptionalJsonFile(paths.receipt))) {
    throw new Error("Partial audit report has no current matching publication receipt; rerun next-step to retry publication.");
  }
  const machine = QuestionAuditFindingsReportSchema.parse(JSON.parse(findings.toString("utf8")));
  if (machine.question_review.completion !== "incomplete") throw new Error("Partial report claims completion.");
  return machine;
}
