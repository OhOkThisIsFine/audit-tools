// sites-pinned: none - Test-suite reduction removed the bound test.
import { readJsonFile } from "audit-tools/shared";
import type { ExternalAnalyzerResults } from "audit-tools/shared";
import { runAuditStep } from "./auditStep.js";
import { getArtifactsDir, getFlag, getRootDir } from "./args.js";

export async function cmdImportExternalAnalyzer(argv: string[]): Promise<void> {
  const artifactsDir = getArtifactsDir(argv);
  const sourcePath = getFlag(argv, "--external-analyzer-results");
  if (!sourcePath) throw new Error("import-external-analyzer requires --external-analyzer-results <path> to a single analyzer report.");
  const input = await readJsonFile<unknown>(sourcePath);
  if (input === null || typeof input !== "object" || !("results" in input) || !Array.isArray(input.results)) {
    throw new Error(
      `External analyzer results at '${sourcePath}' must have a 'results' array, but the field is absent or not an array.`,
    );
  }
  const externalAnalyzerResults = input as ExternalAnalyzerResults;
  // Pass the already-parsed data so runAuditStep does not read the file a second time.
  const result = await runAuditStep({
    root: getRootDir(argv),
    artifactsDir,
    preferredExecutor: "external_analyzer_import_executor",
    externalAnalyzerData: externalAnalyzerResults,
  });
  console.log(
    JSON.stringify(
      {
        artifacts_dir: artifactsDir,
        tool: externalAnalyzerResults.tool,
        received_count: externalAnalyzerResults.results.length,
        selected_executor: result.selected_executor,
        progress_summary: result.progress_summary,
      },
      null,
      2,
    ),
  );
}
