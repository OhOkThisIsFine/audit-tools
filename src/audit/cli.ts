// sites-pinned: none - Test-suite reduction removed the bound test.
import { validateAuditArguments, auditArgumentNames, auditHelpRequested, NEXT_STEP_ARGUMENTS, type AuditArgumentContract } from "./cli/argumentContract.js";
import { requireFunctionalPreflight } from "./cli/functionalPreflight.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCliCommandAllowedFromCwd } from "audit-tools/shared";
import { errorMessage } from "../shared/io/json.js";

import { getArtifactsDir, getFlag, getRootDir } from "./cli/args.js";
import { cmdNextStep } from "./cli/nextStepCommand.js";
import { cmdStatus } from "./cli/statusCommand.js";
import { runSample } from "./cli/sampleRunCommand.js";
import { cmdImportExternalAnalyzer } from "./cli/importExternalAnalyzerCommand.js";
import { cmdIntake } from "./cli/intakeCommand.js";
import { cmdPlan } from "./cli/planCommand.js";
import { cmdValidate } from "./cli/validateCommand.js";
import { cmdConsolidateFindings, cmdMcp, cmdReopenQuestions, cmdSubmit } from "./cli/submitCommand.js";
import { cmdReviewGraph } from "./cli/reviewGraphCommand.js";
import { cmdPrepareReview } from "./cli/prepareReviewCommand.js";
import { cmdSynthesize } from "./cli/synthesizeCommand.js";
import { cmdForceSynthesis } from "./cli/forceSynthesisCommand.js";
import { cmdResynthesize } from "./cli/resynthesizeCommand.js";
import { cmdCleanup } from "./cli/cleanupCommand.js";
import { cmdScoreAudit } from "./cli/scoreAuditCommand.js";
import { cmdRecoverSubmission } from "./cli/recoverSubmissionCommand.js";
import { cmdReopenPurposeLane } from "./cli/reopenPurposeLaneCommand.js";


/**
 * Worker-safe subcommands: the only commands a dispatched worker may run from
 * inside a tool-created worktree (its own review snapshot / implement checkout)
 * — result-scoped submission, validation and read-only graph lookup, whose targets are explicit
 * (`--task` payload, `--artifacts-dir-b64`). Every OTHER command — including
 * explicit `sample-run` and any future command — is refused
 * from a node-worktree context: deny by default, never silently exposed
 * (backlog "shared-state clobber from node context", live 2026-07-22). The
 * packaged wrapper spawns this backend with cwd at the PACKAGE root, so the
 * caller's true cwd arrives via AUDIT_TOOLS_CALLER_CWD (stamped by the
 * wrapper, scrubbed from provider spawns).
 */
const WORKER_SAFE_COMMANDS: ReadonlySet<string> = new Set(["submit", "mcp", "review-graph"]);

/**
 * The ONE route table for the audit CLI. Each row is [verb, handler]; the
 * dispatch below walks it and the unknown-command listing is DERIVED from it —
 * never a second hand-maintained copy that drifts when a verb is added.
 */
export const COMMAND_ROUTES: ReadonlyArray<
  readonly [string, (argv: string[]) => Promise<void>, AuditArgumentContract]
> = [
  ["sample-run", runSample, { switches: ["--force"] }],
  ["next-step", cmdNextStep, NEXT_STEP_ARGUMENTS],
  ["import-external-analyzer", cmdImportExternalAnalyzer, { values: ["--external-analyzer-results"] }],
  ["intake", cmdIntake, {}],
  ["plan", cmdPlan, { values: ["--since"] }],
  ["validate", cmdValidate, {}],
  ["submit", cmdSubmit, { values: ["--work-item", "--from"] }],
  ["review-graph", cmdReviewGraph, { values: ["--graph-index", "--graph-sha256", "--path", "--direction", "--relation", "--offset", "--limit", "--detail", "--symbol", "--cursor"] }],
  ["prepare-review", cmdPrepareReview, { values: ["--work-item", "--work-items", "--workload-sha256"] }],
  ["consolidate-findings", cmdConsolidateFindings, { values: ["--from"] }],
  ["reopen-questions", cmdReopenQuestions, { values: ["--from"] }],
  ["mcp", cmdMcp, {}],
  ["synthesize", cmdSynthesize, {}],
  ["force-synthesis", cmdForceSynthesis, {}],
  ["resynthesize", cmdResynthesize, { values: ["--input"] }],
  ["cleanup", cmdCleanup, { switches: ["--force", "--dry-run"] }],
  ["status", cmdStatus, {}],
  ["score-audit", cmdScoreAudit, { values: ["--findings", "--labels", "--baseline", "--out"] }],
  ["reopen-lane", cmdReopenPurposeLane, { values: ["--lane"] }],
  ["recover-submission", cmdRecoverSubmission, { values: ["--lane", "--submission-id", "--from"], acceptsSemanticResults: true }],
];

async function main(argv: string[]): Promise<void> {
  const command = argv[2];
  const route = COMMAND_ROUTES.find(([verb]) => verb === command);
  if (command === undefined || auditHelpRequested(argv.slice(route ? 3 : 2), route?.[2] ?? {})) {
    console.log(`Usage: audit-code ${route ? command : "<command>"} [options]`);
    if (route) console.log(`Options: ${auditArgumentNames(route[2]).join(", ")}`);
    if (command === "next-step") {
      console.log("--artifacts-dir must be under the audited root; for example, <root>/.audit-tools/audit.");
    }
    console.log(
      `Available commands: ${COMMAND_ROUTES.map(([verb]) => verb).join(", ")}`,
    );
    return;
  }
  assertCliCommandAllowedFromCwd({
    cliName: "audit-code",
    commandName: command,
    workerSafeCommands: WORKER_SAFE_COMMANDS,
    // Raw --root, pre-resolveRepoRoot: the anchoring climb erases the
    // worktree evidence, so the guard must see the unanchored value.
    rawRoot: getFlag(argv, "--root"),
  });
  if (!route) {
    console.error(`Unknown command: ${command}`);
    console.error(
      `Available commands: ${COMMAND_ROUTES.map(([verb]) => verb).join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }
  validateAuditArguments(command, argv.slice(3), route[2]);
  if (route[2].acceptsSemanticResults) await requireFunctionalPreflight(getRootDir(argv), getArtifactsDir(argv));
  await route[1](argv);
}

export async function runCli(argv: string[]): Promise<void> {
  await main(argv).catch((error) => {
    console.error(errorMessage(error));
    if (argv[2] === "next-step") {
      console.error("audit-code next-step failed. Do not follow an existing current-step.json or current-prompt.md " +
        "unless this invocation published it; the files may be from an older invocation.");
    }
    process.exitCode = 1;
  });
}

function isDirectCliExecution(argv: string[]): boolean {
  const entryPath = argv[1];
  if (!entryPath) {
    return false;
  }
  return resolve(entryPath) === fileURLToPath(import.meta.url);
}

if (isDirectCliExecution(process.argv)) {
  await runCli(process.argv);
}
