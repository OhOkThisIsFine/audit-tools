// sites-pinned: none - Test-suite reduction removed the bound test.
import { join, normalize } from "node:path";
import { readOptionalJsonFile } from "../../shared/io/json.js";
import { analyzerRuntimeOverrides, AnalyzerSelectionSchema, CODEBASE_MEMORY, isReservedSupplementalLabel, runtimeOverrideFields, validRuntimeOverride } from "./analyzerSelection.js";
import { z } from "zod";
import { hashContent, stableStringify, type ExistingAnalyzerRuntime } from "audit-tools/shared";
import type { ArtifactBundle } from "../io/artifacts.js";
import { ExternalAnalyzerToolStatusSchema, isDegradedExternalAnalyzerStatus, type ExternalAnalyzerToolStatus } from "../../shared/analyzers/types.js";

export { CODEBASE_MEMORY } from "./analyzerSelection.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
type CalibrationRunner = "registered" | "host" | "indexer";
const measuredSyntax = z.object({ tool_statuses: z.array(ExternalAnalyzerToolStatusSchema) });

const explanation = z.string().trim().min(1).max(2000);
export const AnalyzerCalibrationSchema = z.strictObject({
  input_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  decisions: z.array(z.strictObject({
    tool: z.string().min(1),
    action: z.enum(["accept", "retry", "limited"]),
    reason: explanation,
    coverage: explanation,
    ...runtimeOverrideFields,
    change: z.strictObject({
      kind: z.enum(["environment", "configuration"]),
      detail: explanation,
    }).optional(),
    measurement: z.strictObject({
      attempt_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      outcome: z.enum(["complete", "partial", "failed"]),
      evidence: explanation,
    }).optional(),
    recovery: z.strictObject({
      failure: z.enum(["partial", "complete"]),
      disposition: z.enum(["exhausted", "permission_refused"]),
      detail: explanation,
    }).optional(),
  })).max(100),
  unresolved: z.array(explanation).max(100),
});

function retrySignature(runtime: ExistingAnalyzerRuntime | undefined, change: { kind: string; detail: string }) {
  const spelling = (path: string) => process.platform === "win32" ? normalize(path).toLowerCase() : normalize(path);
  return hashContent(stableStringify([
    runtime ? [spelling(runtime.executable), runtime.localRules ? spelling(runtime.localRules) : null] : null,
    change.kind, change.detail.replace(/\s+/gu, " ").trim(),
  ]));
}

export function analyzerCalibrationRequest(bundle: ArtifactBundle, selection: unknown) {
  const parsedSelection = AnalyzerSelectionSchema.safeParse(selection);
  const selectedTools = parsedSelection.success
    ? new Set(parsedSelection.data.decisions.filter(row => row.action === "run").map(row => row.tool))
    : new Set<string>();
  const acquisition = bundle.external_analyzer_acquisition;
  type Status = { row: ExternalAnalyzerToolStatus; runner: CalibrationRunner; requestedScope?: string; measuredAs?: string; supplementalAs?: string };
  const statuses = new Map<string, Status>();
  const absent = (tool: string): ExternalAnalyzerToolStatus => ({ tool, status: "not_resolved", resolved: false });
  const automatic = new Map<string, Status>();
  for (const row of acquisition?.tool_statuses ?? []) {
    if (row.status !== "skipped" || selectedTools.has(row.tool)) automatic.set(row.tool, { row, runner: "registered" });
  }
  for (const tool of selectedTools) {
    if (!automatic.has(tool)) automatic.set(tool, { row: absent(tool), runner: "registered" });
  }
  const graph = acquisition?.codebase_memory;
  if (graph) automatic.set(CODEBASE_MEMORY, { runner: "indexer", row: {
    tool: CODEBASE_MEMORY, status: graph.status, resolved: graph.status !== "not_resolved", error: graph.error,
  } });

  const syntax = measuredSyntax.safeParse(bundle.syntax_resolution_status);
  for (const row of syntax.success ? syntax.data.tool_statuses : []) {
    if (row.status !== "skipped") statuses.set(row.tool, { row, runner: "host" });
  }
  for (const report of bundle.external_analyzer_results ?? []) {
    // This shared collection also holds automatic results and imports. A shared
    // report cannot establish a separate same-name host measurement; the
    // dedicated syntax status above has independent provenance.
    if (report.tool_statuses?.length) {
      for (const row of report.tool_statuses) {
        if (row.status !== "skipped" && !statuses.has(row.tool) && !automatic.has(row.tool)) {
          statuses.set(row.tool, { row, runner: "host" });
        }
      }
    } else if (report.tool !== "syntax_resolution_executor" && !automatic.has(report.tool) && !statuses.has(report.tool)) {
      statuses.set(report.tool, { row: absent(report.tool), runner: "host" });
    }
  }

  const checks = parsedSelection.success ? parsedSelection.data.additional_checks : [];
  const occupied = new Set([...statuses.keys(), ...automatic.keys(), ...checks.map(check => check.tool)]);
  const relabeled: [string, string][] = [];
  const distinctHostLabel = (original: string, suffix: string) => {
    const base = `${original} (${suffix})`;
    let name = base;
    for (let n = 2; occupied.has(name) || isReservedSupplementalLabel(name); n++) name = `${base} ${n}`;
    occupied.add(name);
    relabeled.push([original, name]);
    return name;
  };
  // A recorded host result carrying the raw registered ID is not the registered
  // run, nor is it proof of the separately requested scope.
  for (const [tool, status] of statuses) {
    if (!automatic.has(tool)) continue;
    const name = distinctHostLabel(tool, "recorded host check");
    statuses.delete(tool);
    statuses.set(name, { ...status, row: { ...status.row, tool: name }, measuredAs: tool });
  }
  for (const check of checks) {
    const tool = isReservedSupplementalLabel(check.tool) || automatic.has(check.tool)
      ? distinctHostLabel(check.tool, "supplemental host check") : check.tool;
    statuses.set(tool, { row: statuses.get(tool)?.row ?? absent(tool), runner: "host", requestedScope: check.scope, supplementalAs: tool !== check.tool ? check.tool : undefined });
  }
  for (const [tool, status] of automatic) statuses.set(tool, status);
  const runtimes = new Map(Object.entries(analyzerRuntimeOverrides(parsedSelection.success ? parsedSelection.data.decisions : [])));
  const previousRetries = new Map<string, Set<string>>();
  const latestRetry = new Map<string, string>();
  for (const retry of bundle.external_analyzer_acquisition?.calibration_retries ?? []) {
    for (const row of retry.tools) {
      const override = analyzerRuntimeOverrides([row])[row.tool];
      if (override) runtimes.set(row.tool, override);
      if (row.change) {
        latestRetry.set(row.tool, hashContent(stableStringify([retry.input_sha256, retry.at, row.change])));
        const signatures = previousRetries.get(row.tool) ?? new Set<string>();
        signatures.add(retrySignature(runtimes.get(row.tool), row.change));
        previousRetries.set(row.tool, signatures);
      }
    }
  }
  const admitted = new Set(bundle.file_disposition?.files.filter(file => file.status === "included").map(file => file.path));
  const measurementScope = hashContent(stableStringify({
    files: bundle.repo_manifest?.files, disposition: bundle.file_disposition?.files,
    selection: parsedSelection.success ? parsedSelection.data.input_sha256 : null,
  }));
  const tools = [...statuses.values()].map(({ row, runner, requestedScope, measuredAs, supplementalAs }) => {
    const admittedSkipped = row.reported_coverage?.skipped.filter(path => admitted.has(path)) ?? [];
    const measurementAttempt = runner === "host" ? hashContent(stableStringify({
      tool: row.tool, scope: requestedScope, measurementScope,
      ...(measuredAs && { measuredAs }), ...(supplementalAs && { supplementalAs }),
      retry: latestRetry.get(row.tool),
    })) : undefined;
    return { ...row, runner, requestedScope, measurementAttempt, admittedSkipped,
      incomplete: isDegradedExternalAnalyzerStatus(row) || Boolean(row.source_read_failures) || admittedSkipped.length > 0,
      findings: measuredAs || supplementalAs ? 0 :
        bundle.external_analyzer_results?.find(entry => entry.tool === row.tool)?.results.length ?? 0 };
  });
  const input_sha256 = hashContent(stableStringify({
    manifest: bundle.repo_manifest?.files, disposition: bundle.file_disposition?.files,
    acquisition, syntax: bundle.syntax_resolution_status, results: bundle.external_analyzer_results, selection,
    ...(relabeled.length && { relabeled }),
  }));
  return { input_sha256, tools, runtimes, previousRetries };
}

export type AnalyzerCalibrationRequest = ReturnType<typeof analyzerCalibrationRequest>;

export function currentAnalyzerCalibration(value: unknown, request: AnalyzerCalibrationRequest) {
  const answer = AnalyzerCalibrationSchema.safeParse(value);
  if (!answer.success || answer.data.input_sha256 !== request.input_sha256) return;
  const byId = new Map(answer.data.decisions.map(row => [row.tool, row]));
  if (byId.size !== answer.data.decisions.length || byId.size !== request.tools.length) return;
  if (!request.tools.every(tool => {
    const row = byId.get(tool.tool);
    if (!row || !validRuntimeOverride(row, row.action === "retry" && tool.runner === "registered") ||
        (row.action === "retry" && !row.change) ||
        (row.measurement && (tool.runner !== "host" ||
          row.measurement.attempt_sha256 !== tool.measurementAttempt))) return false;
    if (row.action === "retry" && row.change) {
      const runtime = analyzerRuntimeOverrides([row])[row.tool] ?? request.runtimes.get(row.tool);
      if (request.previousRetries.get(row.tool)?.has(retrySignature(runtime, row.change))) return false;
    }
    if (row.action === "limited") {
      if (!row.recovery || row.measurement?.outcome === "complete") return false;
      return !row.measurement || row.recovery.failure === (row.measurement.outcome === "partial" ? "partial" : "complete");
    }
    if (tool.status === "skipped" && tool.runner === "registered") return false;
    if (row.action === "accept") {
      if (tool.runner === "host") return row.measurement?.outcome === "complete";
      return !tool.incomplete;
    }
    return true;
  })) return;
  return answer.data;
}

// sites-pinned: tests/purpose-handoff-entry.test.mjs
/** Use calibrated dispositions when current; otherwise keep observed gaps visible. */
export async function readAnalyzerCoverageGaps(artifactsDir: string, bundle: ArtifactBundle): Promise<string[]> {
  const raw = await readOptionalJsonFile<unknown>(join(artifactsDir, "analyzer-calibration.json"));
  const selection = await readOptionalJsonFile<unknown>(join(artifactsDir, "analyzer-selection.json"));
  const request = analyzerCalibrationRequest(bundle, selection);
  const receipt = currentAnalyzerCalibration(raw, request);
  if (!receipt || receipt.decisions.some(row => row.action === "retry")) {
    return request.tools.filter(tool => tool.incomplete).map(tool =>
      tool.tool + " (" + tool.status + "): no current analyzer calibration verifies coverage.");
  }
  // Selection precedes execution and can contain superseded permission or coverage assumptions.
  // Only the calibrated measurement may supply report coverage notes.
  const notes = [
    ...receipt.unresolved,
    ...receipt.decisions.flatMap(row => row.action === "limited" ? [row.tool + " (" + row.recovery?.failure + " failure): " + row.coverage] : []),
  ];
  return [...new Set(notes.map(note => note.replace(/\s+/gu, " ").trim()))];
}
