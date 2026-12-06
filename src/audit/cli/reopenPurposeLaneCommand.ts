// sites-pinned: tests/purpose-handoff-entry.test.mjs
import { lstat, mkdir, mkdtemp, readFile, realpath, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hashContent } from "../../shared/hash.js";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import { errorMessage, isFileMissingError, withFsRetry } from "../../shared/io/json.js";
import { resolveContainedPath } from "../../shared/submission/submissionIdentity.js";
import { appendSubmissionEvent, readSubmissionLedger, SUBMISSION_LEDGER_EVENT_CONTRACT_VERSION } from "../../shared/submission/submissionLedger.js";
import { getArtifactsDir, getFlag, getRootDir } from "./args.js";
import { outputJson } from "./cliHelpers.js";
import { AUDIT_GATE_SUBMISSION_SCOPE, laneSubmissionId, laneSubmissionPath } from "./laneSubmissions.js";
import { nextStepCommand, renderAuditCommand } from "./prompts.js";

export function purposeSealPath(artifactsDir: string, lane: string): string {
  if (!/^purpose_[a-z_]+_[a-f0-9]{24}$/.test(lane)) {
    throw new Error("reopen-lane requires the exact purpose lane ID from the validation error.");
  }
  return join(artifactsDir, "purpose-review", "sealed", lane + ".json");
}

export async function readPurposeSeal(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isFileMissingError(error)) return undefined;
    throw new Error("Purpose review: cannot read the sealed result at " + path +
      ". Restore read access and run next-step again. " + errorMessage(error), { cause: error });
  }
}

function ledgerRow(lane: string, bytes: Buffer) {
  return {
    contract_version: SUBMISSION_LEDGER_EVENT_CONTRACT_VERSION,
    run_id: AUDIT_GATE_SUBMISSION_SCOPE,
    submission_id: laneSubmissionId(lane),
    lane,
    content_sha256: hashContent(bytes),
    recorded_at: new Date().toISOString(),
  };
}

async function latestSealDecision(artifactsDir: string, row: ReturnType<typeof ledgerRow>) {
  const events = await readSubmissionLedger(artifactsDir);
  if (events.read_error) throw new Error(events.read_error);
  return [...events].reverse().find(event => event.submission_id === row.submission_id &&
    (event.kind === "rejected" || event.kind === "removed_by_operator"));
}

export async function invalidPurposeSeal(opts: {
  root: string; artifactsDir: string; lane: string; bytes: Buffer; error: unknown; assertOwnership: () => Promise<void>;
}): Promise<Error> {
  const { root, artifactsDir, lane, bytes, error, assertOwnership } = opts;
  const row = ledgerRow(lane, bytes);
  const previous = await latestSealDecision(artifactsDir, row);
  if (previous?.kind !== "rejected" || previous.content_sha256 !== row.content_sha256) {
    await assertOwnership();
    await appendSubmissionEvent(artifactsDir, { ...row, kind: "rejected", issue_code: "submission_contract_invalid", message: errorMessage(error) });
  }
  const command = renderAuditCommand(["reopen-lane", "--root", root, "--artifacts-dir", artifactsDir, "--lane", lane]);
  return new Error("Purpose review: the sealed result at " + purposeSealPath(artifactsDir, lane) +
    " no longer validates. Run " + command + ", then run " + nextStepCommand(root, artifactsDir) +
    " for a fresh submission. " +
    errorMessage(error), { cause: error });
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Expected an ordinary artifact file: " + path);
    return true;
  } catch (error) {
    if (isFileMissingError(error)) return false;
    throw error;
  }
}

export async function cmdReopenPurposeLane(argv: string[]): Promise<void> {
  const lane = getFlag(argv, "--lane") ?? "";
  const root = getRootDir(argv);
  const artifactsDir = resolveContainedPath(root, getArtifactsDir(argv), "reopen-lane --artifacts-dir");
  const sealed = purposeSealPath(artifactsDir, lane);
  await withArtifactTreeHold(artifactsDir, undefined, async assertOwnership => {
    if (!await isRegularFile(sealed)) throw new Error("No sealed result for " + lane + "; run next-step.");
    const realRoot = await realpath(root);
    for (const path of [artifactsDir, dirname(sealed)]) {
      resolveContainedPath(realRoot, await realpath(path), "reopen-lane artifact directory");
    }
    const bytes = await readFile(sealed);
    const row = ledgerRow(lane, bytes);
    const previous = await latestSealDecision(artifactsDir, row);
    if (previous?.kind !== "rejected" || previous.content_sha256 !== row.content_sha256) {
      throw new Error("No validation refusal matches the current seal for " + lane + "; run next-step to validate it.");
    }

    const inbox = laneSubmissionPath(artifactsDir, lane);
    const hasInbox = await isRegularFile(inbox);
    if (hasInbox) resolveContainedPath(realRoot, await realpath(dirname(inbox)), "reopen-lane inbox directory");
    const history = join(artifactsDir, "purpose-review", "reopened");
    await assertOwnership();
    await mkdir(history, { recursive: true });
    resolveContainedPath(realRoot, await realpath(history), "reopen-lane archive directory");
    const archive = await mkdtemp(join(history, lane + "-"));
    const archivedSeal = join(archive, basename(sealed));
    const archivedInbox = join(archive, "inbox.json");
    const moved: Array<[string, string]> = [];
    try {
      // The old inbox may contain the same rejected answer. Preserve it as evidence,
      // but do not let it silently re-seal on the next draw.
      for (const [from, to] of [...(hasInbox ? [[inbox, archivedInbox] as const] : []), [sealed, archivedSeal] as const]) {
        await assertOwnership();
        await withFsRetry(() => rename(from, to));
        moved.push([from, to]);
      }
      await assertOwnership();
      await appendSubmissionEvent(artifactsDir, { ...row, kind: "removed_by_operator",
        message: "Reopened invalid sealed purpose lane; archived at " + archivedSeal });
    } catch (error) {
      for (const [from, to] of moved.reverse()) {
        await assertOwnership();
        if (!await isRegularFile(from)) await withFsRetry(() => rename(to, from));
      }
      throw error;
    }
    outputJson({ status: "reopened", lane, archived_seal: archivedSeal, ...(hasInbox ? { archived_inbox: archivedInbox } : {}) });
  });
}
