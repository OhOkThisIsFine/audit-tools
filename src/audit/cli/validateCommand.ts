// sites-pinned: none - Test-suite reduction removed the bound test.
import { join } from "node:path";
import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
import {
  SESSION_INTENT_RELATIVE_PATH,
  loadSessionIntent,
  pushValidationIssue,
} from "audit-tools/shared";
import { loadArtifactBundle } from "../io/artifacts.js";
import { validateArtifactBundle } from "../validation/artifacts.js";
import { getArtifactsDir, getRootDir } from "./args.js";

export async function cmdValidate(argv: string[]): Promise<void> {
  const artifactsDir = getArtifactsDir(argv);
  const root = getRootDir(argv);
  const bundle = await withArtifactTreeHold(artifactsDir, undefined, () => loadArtifactBundle(artifactsDir));
  const artifactIssues = validateArtifactBundle(bundle);
  const sessionIssues: typeof artifactIssues = [];
  const sessionConfigPath = join(root, ...SESSION_INTENT_RELATIVE_PATH.split("/"));
  const sessionIntent = await loadSessionIntent(root).catch((error: unknown) => {
    pushValidationIssue(sessionIssues, sessionConfigPath, error instanceof Error ? error.message : String(error));
    return undefined;
  });
  const issues = [...artifactIssues, ...sessionIssues];

  console.log(
    JSON.stringify(
      {
        artifacts_dir: artifactsDir,
        session_config_path: sessionConfigPath,
        session_config_present: sessionIntent?.status !== "not_configured",
        session_intent: sessionIntent?.intent ?? null,
        artifact_issue_count: artifactIssues.length,
        session_config_issue_count: sessionIssues.length,
        issue_count: issues.length,
        issues,
      },
      null,
      2,
    ),
  );

  process.exitCode = issues.some((issue) => issue.severity === "error") ? 1 : 0;
}
