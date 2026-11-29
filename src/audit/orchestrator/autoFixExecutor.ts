// sites-pinned: tests/formatter-snapshot-only.test.mjs
import type { ArtifactBundle } from "../io/artifacts.js";
import type { ExecutorRunResult } from "./executorResult.js";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { repinRunSnapshot } from "../io/runSnapshot.js";
import type { AnalyzerConsentDecisions } from "audit-tools/shared";
import { hashContent, resolveWithinRoot, uniqueSorted } from "audit-tools/shared";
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
  const prettierConfigured = await hasPrettierConfig(root);
  const before = new Map<string, string>();
  const excludedTargets: string[] = [];
  const candidatePaths = pathsForExtensions(byExtension, [
    ...(prettierConfigured ? PRETTIER_EXTENSIONS : []), "py", "sql", "go",
  ]);
  for (const path of candidatePaths) {
    const source = await readFormatterTarget(snapshotRoot, path);
    if (source === undefined) excludedTargets.push(path);
    else before.set(path, hashContent(source));
  }
  const formatterPaths = (extensions: string[]) =>
    pathsForExtensions(byExtension, extensions).filter(path => before.has(path));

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

  // Persist proposals in the normal JSON result. No live writes, individually
  // atomic or otherwise: a hash check cannot arbitrate an editor's writes.
  const proposals: Array<{
    path: string;
    before_sha256: string;
    formatted_sha256: string;
    formatted_content_base64: string;
  }> = [];
  const unavailableProposals: string[] = [];
  if (executedTools.length > 0 && failedTools.length === 0) {
    for (const [path, beforeHash] of before) {
      const formatted = await readFormatterTarget(snapshotRoot, path);
      if (formatted === undefined) {
        unavailableProposals.push(path);
        continue;
      }
      const formattedHash = hashContent(formatted);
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
  // Reconcile the pin even when every formatter failed. A frozen source also
  // requires the caller's live repository identity; restoration preserves audited bytes.
  if ((executedTools.length > 0 || failedTools.length > 0) && options.artifactsDir !== undefined) {
    await repinRunSnapshot(options.artifactsDir, options.repositoryRoot ?? root);
  }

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
