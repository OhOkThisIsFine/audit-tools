# Development

## Repository layout

- `src/`: implementation code
- `schemas/`: JSON schemas for public and internal artifacts
- `examples/`: illustrative artifact examples (see `examples/README.md`; only the three a contract test names are schema-validated)
- `skills/`: canonical prompts and skill-facing instructions, one subtree per shipped bin
- `tests/`: Node contract tests and regression coverage
- `dist/`: build output (gitignored, not checked in) produced by `npm run build` / the `prepack` script;
  shipped only in the packed npm tarball

## Agent handoff

Long-term product direction lives in [`product.md`](product.md). Current state + immediate next steps are in
[`HANDOFF.md`](../HANDOFF.md); open work in [`backlog.md`](../backlog.md). There is no
shipped-sprint archive — that history lives in git + project memory.

## Build and test

```bash
npm install
npm run check
npm test
node --test tests/audit-workflow-pins.test.mjs tests/audit-smoke.test.mjs
npm run verify:release
```

Run `npm install` from the repository root before running build, check, test, or
package-scoped workflows in a fresh clone or git worktree. Missing
`node_modules` can surface as misleading `audit-tools/shared` export or type
errors because dependents may resolve stale compiled `dist/` output.

The test suite is intentionally contract-heavy. Update tests when changing
schema shape, prompt contracts, host-handoff behavior, installer output, or release
workflow semantics.

## Architecture

The system separates deterministic extraction from bounded LLM judgment: intake, analysis artifacts,
question planning, provider-neutral host workloads, strict result ingestion, and synthesis into
`audit-report.md`. Backend/model selection, concurrency, retries, and transport belong to the host and
are not audit-tools configuration.

**The ordering has one home** — the `PRIORITY` array in `src/audit/orchestrator/nextStep.ts`, walked by
`decideNextStep`. The root `README.md` carries the conceptual grouping with the disclaimer that `PRIORITY` is
authoritative; read the array for the real sequence. Copies of it have drifted before, which is why
neither this file nor any other keeps a second one.

Portability rules:

- tool-specific collectors write tool-agnostic JSON
- prompts consume artifacts and bounded source context
- review answers bind to an issued assignment, question, revision, and frozen snapshot
- coverage gaps are machine-detectable

For the live path, see [Current question review](contracts.md#current-question-review).
`audit-code next-step` issues question assignments; `audit-code submit --work-item <id> --from <file>`
accepts a bound answer. In code, start at `deriveQuestionCycleUnlocked` in
`src/audit/cli/questionReviewCycle.ts` for current answers and coverage, and
`submitWorkItemResult` in `src/audit/cli/submitCommand.ts` for intake.

`AuditTask` and `AuditResult[]` describe the older per-file path. See the
[legacy ingestion reference](contracts.md#legacy-ingestion-reference) when working
with those artifacts, not when answering a current question.

## Adding language analyzers

Language support should be adapter-based. A new analyzer should enrich shared
artifacts instead of inventing a language-specific planning path.

Avoid adding another bespoke manifest or project-file parser by default. First
ask whether the signal is common in expected repositories, whether it provides
direction or ownership that path heuristics cannot, and whether the same value
could come from a generic analyzer-supplied ownership hint.

Preferred outputs:

- graph edges with kind, direction, confidence, and reason
- entrypoints and surfaces
- test-to-source links
- package/module ownership hints, including analyzer-supplied `ownership_roots`
  that become `analyzer-ownership-root-link` graph references
- contract-suite links for small JSON Schema, workflow, package-script, or
  TypeScript type suites when planner metrics show otherwise weak packets
- external boundary hints
- line counts and anchor summaries for large files

Keep deep analyzers optional: a repository should still produce useful packets
from manifests, paths, tests, and external analyzer results when a language has
only fallback support. The three convictions that bind an analyzer author — a command-backed
analyzer proves project intent from repo-local config; semantic affinity stays low-authority; a
generic ownership root before another ecosystem parser — have their one home in `CLAUDE.md`
(standing decisions, *Three analyzer convictions have ONE home*).

## Production readiness

Drive priorities from field trials, not speculation: plan representative
repositories, validate the bundle (`audit-code validate`), and compare the
questions, source coverage, and stated omissions in `review_plan.json` across
runs. Promote extractor or planner changes when those comparisons expose a
concrete gap in how the plan covers the selected lenses. Suggested source files
are starting points, not proof that review happened. The preference for a
generic ownership root over another ecosystem parser is documented in `CLAUDE.md`.

Before treating a build as production-ready, verify the full review loop in one
real host (`next-step` emits the complete workload → the host writes each bound
result → `next-step` ingests them → `validate`), then run the release gate from a clean
checkout (see [`.claude/skills/ship/SKILL.md`](../../.claude/skills/ship/SKILL.md) for what
`npm run verify:release` covers and when to run it; [`release.md`](release.md) covers the
manual host-validation and troubleshooting half). Keep runtime command execution covered when
changing it — including the Windows package-manager-shim path (see the Windows
notes in [`operator-guide.md`](operator-guide.md)). If the
final `audit-report.md` cannot be promoted from `.audit-tools/audit/` to
`.audit-tools/audit-report.md` due to local permissions, completion still succeeds and the
pre-promotion copy under `.audit-tools/audit/` is authoritative.
