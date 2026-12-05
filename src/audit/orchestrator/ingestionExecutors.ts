// sites-pinned: none - Test-suite reduction removed the bound test.
import { admitAnalyzerRows, analyzerManifestPathSet, analyzerPathMembership, analyzerScopeDiagnostic } from "../io/analyzerResultScope.js";
import type { ArtifactBundle } from "../io/artifacts.js";
import {
  ExternalAnalyzerResultItemSchema, ExternalAnalyzerResultsSchema, stableStringify, upsertExternalToolResults,
  type ExternalAnalyzerResults,
} from "audit-tools/shared";
import type { ExecutorRunResult } from "./executorResult.js";

const importedReportMetadataSchema = ExternalAnalyzerResultsSchema.pick({
  tool: true,
  generated_at: true,
  graph_edges: true,
  ownership_roots: true,
});

export function runExternalAnalyzerImportExecutor(
  bundle: ArtifactBundle,
  externalResults: ExternalAnalyzerResults,
): ExecutorRunResult {
  // Only these report fields are importable; native tool statuses are not.
  const metadata = importedReportMetadataSchema.safeParse({
    tool: externalResults.tool,
    generated_at: externalResults.generated_at,
    graph_edges: externalResults.graph_edges,
    ownership_roots: externalResults.ownership_roots,
  });
  if (!metadata.success) {
    const issue = metadata.error.issues[0];
    throw new Error(`Invalid external analyzer report metadata at ${issue.path.join(".")}: ${issue.message}`);
  }
  const { tool, generated_at, graph_edges, ownership_roots } = metadata.data;
  for (const [index, row] of externalResults.results.entries()) {
    const parsed = ExternalAnalyzerResultItemSchema.safeParse(row);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`Invalid external analyzer result at results[${index}]${issue?.path.length ? "." + issue.path.join(".") : ""}: ${issue?.message}`);
    }
  }
  const { admitted, omitted } = admitAnalyzerRows(externalResults.results,
    analyzerPathMembership(analyzerManifestPathSet(bundle.repo_manifest)));
  const diagnostic = analyzerScopeDiagnostic(omitted);
  const prior = bundle.external_analyzer_results?.find(report => report.tool === tool);
  // This door accepts normalized leads, not evidence about an invocation. It
  // cannot replace native receipt provenance or retract earlier positives.
  const withoutReceipt = (row: ExternalAnalyzerResults["results"][number]) => {
    if (!row.provenance?.comparison_fingerprint) return row;
    const { comparison_fingerprint: _receipt, ...provenance } = row.provenance;
    return { ...row, provenance };
  };
  const merge = <T>(oldRows: T[], newRows: T[], key: (row: T) => string = stableStringify): T[] => {
    const seen = new Set(oldRows.map(key));
    return [...oldRows, ...newRows.filter(row => {
      const id = key(row);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })];
  };
  const previous = prior?.results ?? [];
  const results = merge(previous, admitted.map(withoutReceipt), row => stableStringify(withoutReceipt(row)));
  const graph = merge(prior?.graph_edges ?? [], graph_edges ?? []);
  const roots = merge(prior?.ownership_roots ?? [], ownership_roots ?? []);
  if (!prior && omitted && !results.length && !graph.length && !roots.length) {
    return { updated: bundle, artifacts_written: [], progress_summary: diagnostic.trimStart() };
  }
  if (prior && results.length === previous.length && graph.length === (prior.graph_edges?.length ?? 0) &&
      roots.length === (prior.ownership_roots?.length ?? 0)) {
    return { updated: bundle, artifacts_written: [], progress_summary: `Reused existing normalized findings from ${tool}.` + diagnostic };
  }
  const merged: ExternalAnalyzerResults = {
    ...prior, tool, generated_at: generated_at ?? prior?.generated_at, results,
    ...(graph.length ? { graph_edges: graph } : {}), ...(roots.length ? { ownership_roots: roots } : {}),
  };
  const summary = `Imported ${results.length - previous.length} new normalized findings from ${tool}.` + diagnostic;
  return {
    updated: {
      ...bundle,
      external_analyzer_results: upsertExternalToolResults(
        bundle.external_analyzer_results,
        merged,
      ),
      audit_report: undefined,
    },
    artifacts_written: ["external_analyzer_results.json"],
    progress_summary: summary,
  };
}
