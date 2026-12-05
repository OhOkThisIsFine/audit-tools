// sites-pinned: none - Test-suite reduction removed the bound test.
import { readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hashContent } from "../../shared/hash.js";
import { isFileMissingError, writeJsonFile, writeTextFile } from "../../shared/io/json.js";
import {
  auditFindingsPath, auditReportPath, promotedAuditFindingsPath, promotedAuditReportPath,
} from "../../shared/io/auditToolsPaths.js";
import { withFileLock, type AssertLockOwnership } from "../../shared/io/fileLock.js";

export const reportPublicationReceiptPath = (artifactsDir: string): string =>
  join(dirname(promotedAuditReportPath(artifactsDir)), "audit-report-publication.json");

export async function withReportPublicationHold<T>(
  artifactsDir: string,
  body: (assertOwnership: AssertLockOwnership) => Promise<T>,
): Promise<T> {
  const parent = await realpath(dirname(promotedAuditReportPath(artifactsDir)));
  return withFileLock(join(parent, "audit-report-publication.lock"), body);
}

export interface ReportPair {
  markdown: Buffer;
  findings: Buffer;
}

export async function readOptionalReportBytes(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); }
  catch (error) {
    if (!isFileMissingError(error)) throw error;
    return undefined;
  }
}

export const reportPairIdentity = (pair: ReportPair) => ({
  markdown_sha256: hashContent(pair.markdown),
  findings_sha256: hashContent(pair.findings),
});

export async function readVerifiedReportPublication(artifactsDir: string):
  Promise<(ReportPair & { receiptSha256: string }) | undefined> {
  const path = reportPublicationReceiptPath(artifactsDir);
  // Read the receipt on both sides of the member reads. Return exactly the
  // buffers we hashed, never the results of a later open of those paths.
  try {
    const receipt = await readFile(path);
    const [markdown, findings] = await Promise.all([
      readFile(promotedAuditReportPath(artifactsDir)), readFile(promotedAuditFindingsPath(artifactsDir)),
    ]);
    const expected = reportPairIdentity({ markdown, findings });
    const parsed = JSON.parse(receipt.toString("utf8"));
    if (parsed?.version !== 1 || parsed.markdown_sha256 !== expected.markdown_sha256 ||
        parsed.findings_sha256 !== expected.findings_sha256 || !(await readFile(path)).equals(receipt)) return undefined;
    return { markdown, findings, receiptSha256: hashContent(receipt) };
  } catch {
    // Missing, unreadable and malformed all mean "not a verified publication."
    return undefined;
  }
}

export async function requireMatchingReportBytes(path: string, bytes: Buffer): Promise<void> {
  if (!(await readOptionalReportBytes(path))?.equals(bytes)) {
    throw new Error(basename(path) + " did not read back byte-identical to its source");
  }
}

export async function readOwnedReportPublication(artifactsDir: string) {
  const pair = await readVerifiedReportPublication(artifactsDir);
  if (!pair || !(await readOptionalReportBytes(auditReportPath(artifactsDir)))?.equals(pair.markdown) ||
      !(await readOptionalReportBytes(auditFindingsPath(artifactsDir)))?.equals(pair.findings)) return undefined;
  return pair;
}

/** Caller owns the destination continuously from the first member mutation. */
export async function commitReportPublication(
  artifactsDir: string, pair: ReportPair, assertOwnership: AssertLockOwnership,
): Promise<void> {
  await Promise.all([
    requireMatchingReportBytes(auditReportPath(artifactsDir), pair.markdown),
    requireMatchingReportBytes(promotedAuditReportPath(artifactsDir), pair.markdown),
    requireMatchingReportBytes(auditFindingsPath(artifactsDir), pair.findings),
    requireMatchingReportBytes(promotedAuditFindingsPath(artifactsDir), pair.findings),
  ]);
  await assertOwnership();
  await writeJsonFile(reportPublicationReceiptPath(artifactsDir), { version: 1, ...reportPairIdentity(pair) });
  const committed = await readVerifiedReportPublication(artifactsDir);
  if (!committed?.markdown.equals(pair.markdown) || !committed.findings.equals(pair.findings)) {
    throw new Error("The audit report publication receipt could not be verified");
  }
}

const renderPendingPath = (artifactsDir: string) => join(artifactsDir, "audit-render-pending.json");

/** Replay one interrupted render only while both report copies still belong
 * to this run and each Markdown member is either the old or the new bytes. */
export async function resumeReportRender(artifactsDir: string, assertOwnership: AssertLockOwnership): Promise<void> {
  const path = renderPendingPath(artifactsDir);
  const pending = await readOptionalReportBytes(path);
  if (!pending) return;
  const r = JSON.parse(pending.toString("utf8")) as {
    version: number; before: string; findings: string; markdown: string;
  };
  if (r.version !== 1 || typeof r.markdown !== "string" || !/^[a-f0-9]{64}$/.test(r.before) ||
      !/^[a-f0-9]{64}$/.test(r.findings)) throw new Error("Invalid pending audit report render.");
  const markdown = Buffer.from(r.markdown);
  const next = hashContent(markdown);
  const [working, promoted, findings, promotedFindings, receipt] = await Promise.all([
    readFile(auditReportPath(artifactsDir)), readFile(promotedAuditReportPath(artifactsDir)),
    readFile(auditFindingsPath(artifactsDir)), readFile(promotedAuditFindingsPath(artifactsDir)),
    readFile(reportPublicationReceiptPath(artifactsDir)),
  ]);
  const owned = JSON.parse(receipt.toString("utf8"));
  if (owned.version !== 1 || owned.findings_sha256 !== r.findings ||
      ![r.before, next].includes(owned.markdown_sha256) ||
      hashContent(findings) !== r.findings || !findings.equals(promotedFindings) ||
      ![working, promoted].every(bytes => [r.before, next].includes(hashContent(bytes)))) {
    throw new Error("Pending audit report render does not match the current report pair.");
  }
  await assertOwnership();
  if (!markdown.equals(working)) await writeTextFile(auditReportPath(artifactsDir), r.markdown);
  await assertOwnership();
  if (!markdown.equals(promoted)) await writeTextFile(promotedAuditReportPath(artifactsDir), r.markdown);
  await commitReportPublication(artifactsDir, { markdown, findings }, assertOwnership);
  await assertOwnership();
  await unlink(path);
}

export async function publishReportRender(
  artifactsDir: string, markdown: string, prior: ReportPair, assertOwnership: AssertLockOwnership,
): Promise<void> {
  const pair = { markdown: Buffer.from(markdown), findings: prior.findings };
  if (pair.markdown.equals(prior.markdown)) return;
  await assertOwnership();
  await writeJsonFile(renderPendingPath(artifactsDir), {
    version: 1, before: hashContent(prior.markdown), findings: hashContent(prior.findings), markdown,
  });
  await resumeReportRender(artifactsDir, assertOwnership);
}
