# CLI discovery check

<!-- review-routing: backlog-forward -->

**All 19 command handlers appear in broad review questions. Only one appears in a behavior question tied to a specific operation.** The distinction matters because a reviewer can inspect a file without being asked to establish each command’s outcome.

## Independent inventory

The November 6 self-audit manifest pins `src/audit/cli.ts` to SHA-256 `31261be9c1ce16b6cce828dc33cdaf275dc612e750226e1f38571b610caff881`. The 6,357 bytes from `git show ab1e9862:src/audit/cli.ts` match exactly. At that revision, `COMMAND_ROUTES` (lines 74–96) lists 19 verbs. Imports on lines 20–38 map each handler to its module. The function `main` selects a route by verb on line 100 and invokes its handler on line 127. The graph index predates the snapshot, so the frozen file determines this inventory.

## Comparison

I checked all 105 pending questions in the reconstructed plan for snapshot `1fc80ad88f7c667af5474841f35fb6c6be1be47d6ce12ab59487dfa95b115825`. For each handler path, filter questions to the behavior lens and match the path exactly against `source_dependencies` keys of kind `source`. Join `inventory_item_ids` to `inventory_item_id` and count matches by inventory kind. Each result below counts distinct questions. Module paths are relative to `src/audit/cli/`.

| Verb | Handler | Module | Invariant questions | Operation questions |
|---|---|---|---:|---:|
| `sample-run` | `runSample` | `sampleRunCommand.ts` | 3 | 0 |
| `next-step` | `cmdNextStep` | `nextStepCommand.ts` | 3 | 0 |
| `import-external-analyzer` | `cmdImportExternalAnalyzer` | `importExternalAnalyzerCommand.ts` | 2 | 0 |
| `intake` | `cmdIntake` | `intakeCommand.ts` | 2 | 0 |
| `plan` | `cmdPlan` | `planCommand.ts` | 2 | 0 |
| `ingest-results` | `cmdIngestResults` | `ingestResultsCommand.ts` | 3 | 0 |
| `explain-task` | `cmdExplainTask` | `explainTaskCommand.ts` | 2 | 0 |
| `update-runtime-validation` | `cmdUpdateRuntimeValidation` | `updateRuntimeValidationCommand.ts` | 2 | 0 |
| `validate` | `cmdValidate` | `validateCommand.ts` | 2 | 0 |
| `validate-results` | `cmdValidateResults` | `validateResultsCommand.ts` | 3 | 0 |
| `requeue` | `cmdRequeue` | `requeueCommand.ts` | 2 | 0 |
| `synthesize` | `cmdSynthesize` | `synthesizeCommand.ts` | 2 | 0 |
| `force-synthesis` | `cmdForceSynthesis` | `forceSynthesisCommand.ts` | 2 | 0 |
| `resynthesize` | `cmdResynthesize` | `resynthesizeCommand.ts` | 2 | 0 |
| `cleanup` | `cmdCleanup` | `cleanupCommand.ts` | 2 | 0 |
| `status` | `cmdStatus` | `statusCommand.ts` | 2 | 0 |
| `score-audit` | `cmdScoreAudit` | `scoreAuditCommand.ts` | 2 | 0 |
| `recover-submission` | `cmdRecoverSubmission` | `recoverSubmissionCommand.ts` | 2 | 1 |
| `unaccept-results` | `cmdUnacceptResults` | `unacceptResultsCommand.ts` | 3 | 0 |

Two invariant questions include every handler. `behavior:555e5ea86d01b7ea3a72a203` starts at `src/audit/cli.ts` and lists 33 source files. `behavior:b4fbba5f68d2bfc03bf7466e` starts at `src/audit/cli/args.ts` and lists 240. Both add one membership dependency. They ask reviewers to determine which files are entry points and trace their behavior. Five handlers also appear in a third invariant question.

The one operation match is `operation:520f466340aadb7f422e7e8f`. Its `behavior:8608d7c1d976eaa63dde01b4` and `tests:8608d7c1d976eaa63dde01b4` questions start at `tests/audit/recover-submission-mis-route.test.ts` and include `recoverSubmissionCommand.ts`. None of the 19 operation items in the plan starts at the dispatcher or one of these handlers.

## Repeated source demand

The reconstructed plan used `buildQuestionPlanArtifacts` in `src/audit/orchestrator/questionPlanExecutor.ts` at `4271efe2` with the historical repository manifest, file dispositions, surface manifest and critical flows. The two broad groups each produced separate behavior, tests and operability questions. For each question, sum `size_bytes` from the repository manifest once per distinct source path. Exclude membership records.

| Candidate group | Files per question | Bytes per question | Across three questions |
|---|---:|---:|---:|
| `src/audit/` | 33 | 250,188 | 750,564 |
| `src/audit/cli/` | 240 | 3,207,085 | 9,621,255 |

The six questions together account for 10,371,819 of the plan’s 30,631,470 full-file bytes (33.9%). Their union contains 247 files totaling 3,256,370 bytes. The difference of 7,115,449 bytes includes deliberate independent work. It measures repeated source in the plan. Actual reads and token costs depend on reviewer behavior and caching.

## Decision

Compare the command table with the planner before grouping questions. Test whether each route gets a traceable outcome while allowing related commands to share one source read. Keep the broad review as a control to detect losses on behavior spanning commands. This reconstruction cannot establish which commands a reviewer actually examined, how many defects were missed, or what the original audit cost.
