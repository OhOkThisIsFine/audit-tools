// sites-pinned: tests/formatter-snapshot-only.test.mjs
import type { ArtifactBundle } from "../io/artifacts.js";
import type { ExecutorRunResult } from "./executorResult.js";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readExistingRunConsentUnlocked } from "../../shared/analyzerRunConsent.js";
import { repinRunSnapshot } from "../io/runSnapshot.js";
import type { AnalyzerConsentDecisions } from "audit-tools/shared";
import { hashContent, isRecord, isSha256, readOptionalJsonFile, resolveWithinRoot, uniqueSorted, writeJsonFile } from "audit-tools/shared";
import { isAuditExcludedStatus } from "../extractors/disposition.js";
import {
  resolveNodeTool,
  runFirstAvailableCommand,
  type LocalCommandCandidate,
} from "./localCommands.js";

async function tryRunConfiguredFormatter(
  root: string,
  candidates: LocalCommandCandidate[],
  analyzerConsent: AnalyzerConsentDecisions | undefined,
): Promise<"not_found" | "success" | "failed"> {
  const result = await runFirstAvailableCommand(root, candidates, {
    analyzerConsent,
  });
  if (result === null) return "not_found";
  // A recorded operator decline refused every candidate of this formatter.
  if (result.declinedReason) return "not_found";
  if (!result.error && result.exitCode === 0) return "success";
  return "failed";
}

const PRETTIER_CONFIG_FILES = [
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierrc.json5",
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
];

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function hasPrettierConfig(root: string): Promise<boolean> {
  const configChecks = await Promise.all(
    PRETTIER_CONFIG_FILES.map((file) => pathExists(join(root, file))),
  );
  if (configChecks.some(Boolean)) {
    return true;
  }

  const packageJsonPath = join(root, "package.json");
  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
      prettier?: unknown;
    };
    return packageJson.prettier !== undefined;
  } catch {
    // Missing package.json or unparseable JSON => no prettier config.
    return false;
  }
}

async function runFormatter(
  root: string,
  toolName: string,
  candidates: LocalCommandCandidate[],
  executedTools: string[],
  failedTools: string[],
  toolTimings: { tool: string; duration_ms: number }[],
  analyzerConsent: AnalyzerConsentDecisions | undefined,
): Promise<void> {
  const start = Date.now();
  const outcome = await tryRunConfiguredFormatter(root, candidates, analyzerConsent);
  if (outcome === "success") {
    executedTools.push(toolName);
    toolTimings.push({ tool: toolName, duration_ms: Date.now() - start });
  } else if (outcome === "failed") {
    failedTools.push(toolName);
    process.stderr.write(
      JSON.stringify({
        kind: "auto_fix_formatter_failed",
        tool: toolName,
        duration_ms: Date.now() - start,
        ts: new Date().toISOString(),
      }) + "\n",
    );
  }
}

/**
 * Group the eligible (non-excluded) disposition file paths by lowercased
 * extension. Auto-fix formatters MUST run only over the audited in-scope files —
 * never over `.`/the whole repo (a write-scope violation that would reformat
 * gitignored, vendored, or out-of-scope sibling files). The returned paths are
 * the exact targets each formatter is invoked against.
 */
export function buildInScopePathsByExtension(
  bundle: ArtifactBundle,
): Map<string, string[]> {
  const byExtension = new Map<string, string[]>();
  for (const file of bundle.file_disposition!.files) {
    if (isAuditExcludedStatus(file.status)) continue;
    const match = file.path.match(/\.([^.]+)$/);
    if (!match) continue;
    const extension = match[1].toLowerCase();
    const paths = byExtension.get(extension) ?? [];
    paths.push(file.path);
    byExtension.set(extension, paths);
  }
  return byExtension;
}

/** Reject symlinks and links through external snapshot directories as targets. */
async function readFormatterTarget(root: string, path: string): Promise<Buffer | undefined> {
  const target = resolveWithinRoot(root, path, { allowRoot: false });
  if (target === null) return undefined;
  try {
    if (!(await lstat(target)).isFile() || resolveWithinRoot(root, await realpath(target)) === null) {
      return undefined;
    }
    return await readFile(target);
  } catch {
    return undefined;
  }
}

const PRETTIER_EXTENSIONS = ["ts", "js", "tsx", "jsx", "html", "css", "json", "yml", "yaml", "md"];

/** Collect the in-scope paths whose extension is in `extensions`, sorted+deduped. */
function pathsForExtensions(
  byExtension: Map<string, string[]>,
  extensions: string[],
): string[] {
  return uniqueSorted(
    extensions.flatMap((extension) => byExtension.get(extension) ?? []),
  );
}

/**
 * Why the gate returns rather than guarding each formatter: only the prettier
 * branch is config-gated, while black, sqlfluff and gofmt fire on an extension
 * match alone — so on a Go, Python or SQL repo the FIRST mutation is not the
 * prettier call. A gate installed in one branch would be a false close on
 * exactly the repos that have no prettier config.
 */
function autoFixGateRefusal(options: {
  enabled?: boolean;
  dryRun?: boolean;
}): string | null {
  if (options.dryRun === true) return "dry run";
  if (options.enabled !== true) return "not opted in";
  return null;
}

/** Old skipped records had no reason or proposals. Distinguish them from an
 * attempted formatter phase (including one that yielded zero proposals). */
export function autoFixSkippedWithoutGrant(result: unknown): boolean {
  if (!isRecord(result)) return false;
  if ("skip_reason" in result) return result.skip_reason === "not opted in";
  return !("proposals" in result) &&
    Array.isArray(result.executed_tools) && result.executed_tools.length === 0 &&
    Array.isArray(result.failed_tools) && result.failed_tools.length === 0;
}

const Sha256 = z.string().refine(isSha256);
const FormatterResultSchema = z.object({
  proposals: z.array(z.object({
    path: z.string(),
    before_sha256: Sha256,
    formatted_sha256: Sha256,
    formatted_content_base64: z.string(),
  })),
  excluded_targets: z.array(z.string()),
  unavailable_proposals: z.array(z.string()),
  executed_tools: z.array(z.string()),
  failed_tools: z.array(z.string()),
  tool_timings: z.array(z.object({ tool: z.string(), duration_ms: z.number() })),
  timestamp: z.string(),
});

const FormatterJournalSchema = z.object({
  run_id: z.string(),
  snapshot_root: z.string(),
  hashes: z.record(z.string(), Sha256),
  candidate: z.object({ fingerprint: Sha256, result: FormatterResultSchema }).optional(),
});
type FormatterJournal = z.infer<typeof FormatterJournalSchema>;
type FormatterResult = z.infer<typeof FormatterResultSchema>;

/** This is run-local scratch, removed by the current run's normal cleanup. */
async function prepareFormatterJournal(
  artifactsDir: string, repositoryRoot: string, snapshotRoot: string, current: Map<string, string>,
  prior: FormatterJournal | undefined,
): Promise<{ path: string; journal: FormatterJournal }> {
  const consent = await readExistingRunConsentUnlocked(repositoryRoot, artifactsDir);
  if (!consent?.auto_fix || consent.dry_run) {
    throw new Error("Formatting requires a durable grant for this audit run; no formatter was run.");
  }
  const path = join(artifactsDir, "formatter-baseline.json");
  const journal = prior ?? { run_id: consent.run_id, snapshot_root: snapshotRoot, hashes: {} };
  if (journal.run_id !== consent.run_id || journal.snapshot_root !== snapshotRoot) {
    throw new Error("The formatter baseline belongs to another audit snapshot or run; no formatter was run.");
  }
  // Never substitute already formatted bytes for original bytes on retry.
  const originalHashes = new Map(Object.entries(journal.hashes));
  let extended = prior === undefined;
  for (const [file, hash] of current) {
    if (originalHashes.has(file)) continue;
    originalHashes.set(file, hash);
    extended = true;
  }
  if (extended) {
    journal.hashes = Object.fromEntries(originalHashes);
    await writeJsonFile(path, journal);
  }
  return { path, journal };
}

function formatterFingerprint(
  original: Map<string, string>, actual: Map<string, string>, excluded: string[],
): string {
  return hashContent(JSON.stringify([excluded, [...original].map(([path, hash]) => [path, hash, actual.get(path)])]));
}

function proposalsMatch(
  result: FormatterResult, original: Map<string, string>, actual: Map<string, string>, excluded: string[],
): boolean {
  if (result.executed_tools.length === 0 || result.failed_tools.length > 0 ||
      result.unavailable_proposals.length > 0 || JSON.stringify(result.excluded_targets) !== JSON.stringify(excluded)) return false;
  const changed = [...original.keys()].filter(path => original.get(path) !== actual.get(path));
  return changed.length === result.proposals.length && changed.every((path, index) => {
    const proposal = result.proposals[index];
    return proposal.path === path && proposal.before_sha256 === original.get(path) &&
      proposal.formatted_sha256 === actual.get(path) &&
      hashContent(Buffer.from(proposal.formatted_content_base64, "base64")) === proposal.formatted_sha256;
  });
}

export async function runAutoFixExecutor(
  bundle: ArtifactBundle,
  root: string,
  options: {
    /**
     * Recorded consent decisions for the current run. A recorded
     * `declined` for a formatter's tool id vetoes its spawn at the shared
     * admitSpawn-family chokepoint — the same decline-first rule the acquired
     * analyzers face, applied to local tooling. Nothing overrides it.
     */
    analyzerConsent?: AnalyzerConsentDecisions;
    /**
     * Host gate on the whole phase. Only `enabled: true` opts the phase in;
     * `dryRun: true` asks what it WOULD do. Distinct from `analyzerConsent`,
     * which vetoes one named tool: this refuses the phase, whatever tools it
     * would have resolved.
     */
    autoFix?: { enabled?: boolean; dryRun?: boolean };
    /**
     * The live repository identity for repinning. Formatters only run in a
     * separate snapshot and never publish edits to this directory.
     */
    repositoryRoot?: string;
    /** The run's artifacts dir, holding the snapshot record to re-pin. */
    artifactsDir?: string;
  } = {},
): Promise<ExecutorRunResult> {
  if (!bundle.file_disposition) {
    throw new Error("Cannot run auto fix executor without file_disposition");
  }

  // THE GATE — first statement of the body, so it is ahead of every formatter by
  // CONSTRUCTION rather than by a reader checking that the lines above it happen
  // to be pure. Deliberately NOT a revert after the fact: a formatter that has
  // already run has already rewritten the sources, and a crash between the write
  // and the undo would leave the mutation behind — so "dry run" has to mean the
  // spawn never happens, not that it is taken back.
  let refusal = autoFixGateRefusal(options.autoFix ?? {});
  let snapshotRoot = root;
  if (refusal === null) {
    const liveRoot = options.repositoryRoot && await realpath(options.repositoryRoot);
    snapshotRoot = await realpath(root);
    if (!liveRoot || resolveWithinRoot(liveRoot, snapshotRoot) !== null ||
        resolveWithinRoot(snapshotRoot, liveRoot) !== null) {
      refusal = "no separate audit snapshot";
    }
  }
  if (refusal !== null) {
    return {
      updated: {
        ...bundle,
        auto_fixes_applied: {
          skip_reason: refusal,
          executed_tools: [],
          failed_tools: [],
          tool_timings: [],
          timestamp: new Date().toISOString(),
        },
      },
      artifacts_written: ["auto_fixes_applied.json"],
      progress_summary:
        `Phase 1 Deterministic Auto-Fix skipped (${refusal}). ` +
        "No formatter ran and nothing was written.",
    };
  }

  const byExtension = buildInScopePathsByExtension(bundle);
  const raw = options.artifactsDir === undefined ? undefined :
    await readOptionalJsonFile<unknown>(join(options.artifactsDir, "formatter-baseline.json"));
  const prior = raw === undefined ? undefined : FormatterJournalSchema.parse(raw);
  const prettierConfigured = await hasPrettierConfig(root);
  const current = new Map<string, string>();
  const excludedTargets: string[] = [];
  const previousExclusions = new Set(prior?.candidate?.result.excluded_targets);
  // Read old admitted targets for recovery even when the formatter is no longer configured.
  const candidatePaths = uniqueSorted([
    ...pathsForExtensions(byExtension, ["py", "sql", "go"]),
    ...pathsForExtensions(byExtension, PRETTIER_EXTENSIONS).filter(path =>
      prettierConfigured || (prior && Object.hasOwn(prior.hashes, path)) || previousExclusions.has(path)),
  ]);
  for (const path of candidatePaths) {
    const source = await readFormatterTarget(snapshotRoot, path);
    if (source === undefined) excludedTargets.push(path);
    else current.set(path, hashContent(source));
  }
  const journalFile = options.artifactsDir !== undefined && (prior !== undefined || current.size > 0)
    ? await prepareFormatterJournal(options.artifactsDir, options.repositoryRoot!, snapshotRoot, current, prior)
    : undefined;
  const before = new Map(candidatePaths.flatMap(path => {
    const hashes = journalFile?.journal.hashes;
    const hash = hashes && Object.hasOwn(hashes, path) ? hashes[path] : current.get(path);
    return hash === undefined ? [] : [[path, hash] as const];
  }));
  const candidate = prior?.candidate;
  if (candidate && candidate.fingerprint === formatterFingerprint(before, current, excludedTargets)) {
    if (!proposalsMatch(candidate.result, before, current, excludedTargets)) {
      throw new Error("The saved formatting proposals do not match the frozen source; no formatter was run.");
    }
    await repinRunSnapshot(options.artifactsDir!, options.repositoryRoot);
    return {
      updated: { ...bundle, auto_fixes_applied: candidate.result },
      artifacts_written: ["auto_fixes_applied.json"],
      progress_summary: `Recovered ${candidate.result.proposals.length} formatting proposal(s) without rerunning a formatter. The live tree was not modified.`,
    };
  }
  const formatterPaths = (extensions: string[]) =>
    pathsForExtensions(byExtension, extensions).filter(path => current.has(path));

  const executedTools: string[] = [];
  const failedTools: string[] = [];
  const toolTimings: { tool: string; duration_ms: number }[] = [];

  // JS, TS, HTML, CSS, JSON, YAML, MD — restricted to the audited in-scope files.
  const prettierPaths = formatterPaths(PRETTIER_EXTENSIONS);
  if (prettierConfigured && prettierPaths.length > 0) {
    const display = `prettier --write (${prettierPaths.length} in-scope file${prettierPaths.length === 1 ? "" : "s"})`;
    // NO npx fallback arm: `npx --yes prettier` fetches a package from the npm
    // registry and executes it against the audited tree — an acquisition the
    // consent chokepoint exists to gate, hidden inside a formatter resolution
    // order. A formatter must resolve from what the repo/machine already has.
    await runFormatter(root, "prettier", [
      ...resolveNodeTool(
        root,
        join("node_modules", "prettier", "bin", "prettier.cjs"),
        ["--write", "--", ...prettierPaths],
        display,
      ),
      { command: "prettier", args: ["--write", "--", ...prettierPaths], display },
    ], executedTools, failedTools, toolTimings, options.analyzerConsent);
  }

  // Python
  const pythonPaths = formatterPaths(["py"]);
  if (pythonPaths.length > 0) {
    const display = `black (${pythonPaths.length} in-scope file${pythonPaths.length === 1 ? "" : "s"})`;
    await runFormatter(root, "black", [
      { command: "black", args: [...pythonPaths], display },
      // The runner-prefix arms declare their id explicitly — argv derivation
      // would key them `python`/`uvx`/`pipx` and a recorded decline of `black`
      // would never veto them.
      {
        command: "python",
        args: ["-m", "black", ...pythonPaths],
        display,
        toolId: "black",
      },
      { command: "uvx", args: ["black", ...pythonPaths], display, toolId: "black" },
      { command: "pipx", args: ["run", "black", ...pythonPaths], display, toolId: "black" },
    ], executedTools, failedTools, toolTimings, options.analyzerConsent);
  }

  // SQL
  const sqlPaths = formatterPaths(["sql"]);
  if (sqlPaths.length > 0) {
    const display = `sqlfluff fix --force (${sqlPaths.length} in-scope file${sqlPaths.length === 1 ? "" : "s"})`;
    await runFormatter(root, "sqlfluff", [
      { command: "sqlfluff", args: ["fix", "--force", ...sqlPaths], display },
      // Runner-prefix arms declare their id (see the black block above).
      {
        command: "uvx",
        args: ["sqlfluff", "fix", "--force", ...sqlPaths],
        display,
        toolId: "sqlfluff",
      },
      {
        command: "pipx",
        args: ["run", "sqlfluff", "fix", "--force", ...sqlPaths],
        display,
        toolId: "sqlfluff",
      },
    ], executedTools, failedTools, toolTimings, options.analyzerConsent);
  }

  // Go
  const goPaths = formatterPaths(["go"]);
  if (goPaths.length > 0) {
    const display = `gofmt -w (${goPaths.length} in-scope file${goPaths.length === 1 ? "" : "s"})`;
    await runFormatter(root, "gofmt", [
      { command: "gofmt", args: ["-w", ...goPaths], display },
    ], executedTools, failedTools, toolTimings, options.analyzerConsent);
  }

  // A skipped tool is harmless on original bytes, but cannot vouch for partial
  // changes from an interrupted attempt. Another tool's success is not enough.
  const rerunPaths = new Set([
    ...(executedTools.includes("prettier") ? prettierPaths : []),
    ...(executedTools.includes("black") ? pythonPaths : []),
    ...(executedTools.includes("sqlfluff") ? sqlPaths : []),
    ...(executedTools.includes("gofmt") ? goPaths : []),
  ]);
  if (failedTools.length === 0 && [...before].some(([path, hash]) =>
    hash !== current.get(path) && !rerunPaths.has(path))) {
    throw new Error("The audit snapshot has unfinished formatting changes without a validated proposal. Restore formatter capability or restart with a fresh snapshot; the baseline was retained.");
  }

  // Persist proposals in the normal JSON result. No live writes, individually
  // atomic or otherwise: a hash check cannot arbitrate an editor's writes.
  const proposals: Array<{
    path: string;
    before_sha256: string;
    formatted_sha256: string;
    formatted_content_base64: string;
  }> = [];
  const unavailableProposals: string[] = [];
  const after = new Map<string, string>();
  if (executedTools.length > 0 && failedTools.length === 0) {
    for (const [path, beforeHash] of before) {
      const formatted = await readFormatterTarget(snapshotRoot, path);
      if (formatted === undefined) {
        unavailableProposals.push(path);
        continue;
      }
      const formattedHash = hashContent(formatted);
      after.set(path, formattedHash);
      if (formattedHash !== beforeHash) {
        proposals.push({
          path, before_sha256: beforeHash, formatted_sha256: formattedHash,
          formatted_content_base64: formatted.toString("base64"),
        });
      }
    }
  }
  const writeBackDetail = failedTools.length > 0
    ? " No proposals were published because a formatter failed. Partial edits may remain in the audit snapshot."
    : ` ${proposals.length} formatting proposal(s) recorded in auto_fixes_applied.json for review, not applied to the live tree.`;
  const resultsArtifact = {
    ...(failedTools.length > 0 ? {
      failure_reconciliation: {
        source_edits: "retained",
        live_writeback: "withheld",
      },
    } : {}),
    proposals,
    excluded_targets: excludedTargets,
    unavailable_proposals: unavailableProposals,
    executed_tools: executedTools,
    failed_tools: failedTools,
    tool_timings: toolTimings,
    timestamp: new Date().toISOString(),
  };

  // Hand off the exact successful candidate before repinning. If the parent
  // is interrupted before it commits the fold, replay can use the same
  // proven bytes without depending on formatter availability or a rerun.
  if (journalFile && executedTools.length > 0 && failedTools.length === 0 && unavailableProposals.length === 0) {
    await writeJsonFile(journalFile.path, {
      ...journalFile.journal,
      candidate: { fingerprint: formatterFingerprint(before, after, excludedTargets), result: resultsArtifact },
    });
  } else if (candidate && journalFile && (executedTools.length > 0 || failedTools.length > 0)) {
    // A real attempt supersedes a mismatched candidate; a blocked retry does not.
    delete journalFile.journal.candidate;
    await writeJsonFile(journalFile.path, journalFile.journal);
  }

  // Reconcile the pin even when every formatter failed. A frozen source also
  // requires the caller's live repository identity; restoration preserves audited bytes.
  if ((executedTools.length > 0 || failedTools.length > 0) && options.artifactsDir !== undefined) {
    await repinRunSnapshot(options.artifactsDir, options.repositoryRoot ?? root);
  }

  let progressDetail: string;
  if (executedTools.length === 0 && failedTools.length === 0) {
    progressDetail = "Formatters executed: None.";
  } else if (failedTools.length === 0) {
    progressDetail = `Formatters executed: ${executedTools.join(", ")}.`;
  } else if (executedTools.length === 0) {
    progressDetail = `Formatters executed: None. Formatters failed: ${failedTools.join(", ")}.`;
  } else {
    progressDetail = `Formatters executed: ${executedTools.join(", ")}. Formatters failed: ${failedTools.join(", ")}.`;
  }

  return {
    updated: {
      ...bundle,
      auto_fixes_applied: resultsArtifact,
    },
    artifacts_written: ["auto_fixes_applied.json"],
    progress_summary: `Phase 1 Deterministic Auto-Fix complete. ${progressDetail}${writeBackDetail}`,
  };
}
