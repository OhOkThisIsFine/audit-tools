# Operator Guide

## Install and bootstrap

Install once:

```bash
npm install -g audit-tools
```

Then invoke `/audit-code` in a supported host. The prompt idempotently
bootstraps the current repository with:

```bash
audit-code ensure --quiet
```

For setup repair or inspection, use the installer verbs, plus the
`audit-code prompt-path` helper. Their one home is
[`product.md`](product.md#supported-surfaces): the installer-verb block there is
generated from the module both bins read, and `audit-code <verb> --help` prints
the same summary plus its options.

The install surface includes the repo-local import prompt, getting-started
guide, manifest, and the host-specific command or skill files supported by the
active environment. `.audit-code/install/GETTING-STARTED.md` is the canonical
repo-local bootstrap handoff.

**OpenCode V2:** Unlike V1, OpenCode V2 allows access outside the project by
default. To keep the V1 prompt, add the `external_directory` `ask` rule from
the [OpenCode migration guide](https://opencode.ai/docs/migrate-v1/#permissions-and-tools)
as a fallback in your own global OpenCode configuration, before any existing
matching rules so they still win. Keep any existing blanket `deny` instead of
replacing it. Do not add the fallback as a project or agent override: those
rules can supersede restrictions inherited from your global configuration.

## Conversation and host boundary

The conversation is the product surface. audit-tools owns deterministic
discovery, planning, persisted state, result validation, and synthesis. It does
not select or launch execution backends. When semantic review is ready it emits
a complete, provider-neutral host workload; the conversation host decides how
to assign those bounded items and writes the bound result files.

Each `next-step` invocation writes:

```text
.audit-tools/audit/steps/current-step.json
.audit-tools/audit/steps/current-prompt.md
```

Follow only the returned prompt. A review handoff also writes a versioned host
workload and result-map path under `.audit-tools/audit/`. Result ingestion binds
every result to its run, work item and prompt and verifies it before state
advances; the mechanical check set is the generated block in
[`contracts.md`](contracts.md). Replaying an already accepted result is a no-op.

There are no provider, model, routing, quota, context-window, worker-command, or
headless-launch settings in audit-tools. Parallelism and concrete execution
choices belong to the host runtime.

## Audit workflow

After the normal evidence preparation and scope checkpoint, the audit lead
uses one factual purpose map and a frozen evidence index. A focused operation
can stay with one reviewer, including the lead. For a broad audit, the lead
assigns distinct questions about the project's observable promises and the
host also starts one audit-wide behavior reviewer in a fresh context. That
reviewer's inputs contain no primary plans or conclusions. Its first valid
handoff is sealed before integration and retained with its binding.

Follow the emitted roles: a named observation can continue the existing trace,
trigger fresh discovery, or be independently challenged. A required assignment
with no result stays pending; a declaration of unavailability does not count as
a clean answer. An evidenced zero-candidate answer is valid. The operator can
resume against the same frozen snapshot and assignment.

At confirmation, state the concrete commitment instead of selecting a depth
or challenge preset. Ask for comprehensive coverage to include every admitted
range and behavior; otherwise the audit targets material behaviors. A design
comparison is an ordinary named question. Ask for independent review of the
plan and every primary report when that check is required, even if a report is
clean or the plan notes no blockers.

Integration links retained effects to final finding IDs. A merge keeps distinct
supported effects and their origins; narrowing requires source evidence for
both the change and what remains supported. Inaccessible evidence is disclosed,
not treated as clean. The same accepted findings drive the Markdown and the
structured remediation handoff. The tool recomputes remaining work after
each accepted coverage round and keeps revisiting accessible gaps. A pause or
a genuine limitation produces a resumable partial pair, not a completed run.
Use `next-step --pause-audit` to record an explicit pause, then normal
`next-step` to resume without losing the freeze or receipts. Once an evidence
blocker is cleared, use the reported `--retry-coverage` command. The same
command can request another mapping repair when the retained evidence points
to an incorrect map. It keeps accepted findings and checked paths whose
obligations have not changed. To reopen a
named integration-only question, use the reported `--retry-synthesis` command;
accepted reviews and independent checks are retained. Supported older checkpoints retain their evidence and scope; the normal entry point
shows a partial checkpoint when an older binding cannot safely be resumed.


## Custom ordinary review lenses

At scope confirmation, tell the host which question to investigate, where to
start, and what each part should establish. The host records the lens in the
current intent checkpoint. For example, inside that checkpoint's
`lens_selection`:

```json
{
  "include": ["behavior", "custom:maintainer-ownership"],
  "custom": {
    "answered_at": "<copy this checkpoint's confirmed_at>",
    "definitions": [{
      "lens": "custom:maintainer-ownership",
      "questions": [{
        "key": "route-owner",
        "title": "Ownership of request routing",
        "expectation": "Trace who can change the route and who supports its callers.",
        "source_refs": [{"path": "src/routes.ts", "start_line": 10}],
        "parts": [{"part_id": "owner", "expectation": "Name the owner and cite their declaration."}]
      }]
    }]
  }
}
```

`include` is the exact lens allowlist. Keep question keys stable and use unique
lowercase hyphenated keys and part IDs. Each question needs at least one
repository-relative frozen source path already admitted for this run. Line spans
are optional, 1-based, and must fit the frozen file. An unconfigured custom
name or an unbindable question is reported as omitted, not covered. These
definitions do not configure conceptual design-review perspectives.

## Functional preflight and review context

The first audit `next-step` emits a `functional_preflight` prompt with the exact
report path and current run identity. The host records source and relationship
inspection it actually performed. Installed tool names alone do not establish
capability. Both capabilities permit `ready`; unavailable source inspection
requires `stop`. Limited relationship inspection permits `degraded` only with an
explicit operator decision and a concrete limitation carried into the audit report.
A missing or stale declaration does not permit semantic work, including through
direct ingestion or recovery commands. Follow the emitted prompt rather than
inventing capability fields or reusing another run's declaration.

Some review lanes require an independent context. Their prompts specify a bound
review envelope and output path; ordinary work items retain their normal result
contract. Unavailable required review pauses instead of silently becoming self-review.
A declaration describes the host's context, not verified reviewer identity. See
[semantic review submissions](contracts.md#semantic-review-submissions).

## Backend fallback

From the target repository root:

```bash
audit-code next-step
```

The wrapper defaults artifacts to `<repo-root>/.audit-tools/audit` and advances
one bounded, persisted step. `status` can show a last-published preflight even before
the audit state exists; it does not ingest a newly written preflight response.
Useful diagnostic and recovery commands include:

```bash
audit-code status
audit-code validate
audit-code synthesize
audit-code resynthesize
audit-code cleanup --dry-run
```

`synthesize` (also `force-synthesis`) renders the deterministic working report
once all current review questions have accepted answers. It does not accept
staged results, skip earlier obligations, or finish the narrative and report
handoff. Run `next-step` to advance any of those steps.

Use `audit-code plan` to run the deterministic preparation steps without
dispatching review. It stops at the first step that needs the host. The
purpose review is one of those stops; `plan` never runs the step behind it.
Submit a response to an issued question with the exact `audit-code submit`
command in its assignment. Submit validates the binding and records the result
in the current run; a refusal does not change the ledger.

For a deep conceptual review, the promoted `audit-findings.json` also retains
`conceptual_attribution`, so candidate-to-finding links are available after
temporary review files are removed. The issued prompt digest identifies the exact
review context; the separate perspective instruction digest identifies the
name and instructions for that reviewer, independent of the round. Missing
digests in an older round mean they were not recorded. The Markdown report shows
exclusive and shared judge-stage survivors, candidate rejections and pairwise
overlaps. These are observed counts from this panel, not estimates of what a
smaller panel would find. To query a subset, count distinct `finals` whose
`perspective_ids` intersect that subset; count `judge_added` separately.
Use comparable repeated rounds with different panels to test how much work each
is worth. Source grounding, judge confirmation, and downstream independent
verification remain separate: a linked question or finding is not itself credit
for having independently verified its result.

The question-based machine report records current and historical accepted
answers, part-level coverage, gaps, disagreements and their recorded decisions,
and evidence identities. A report can be incomplete while carrying confirmed
defects. Findings on one part don't close another. Design opportunities and
leads are visible but are not actionable remediation findings. Consolidation
requires a recorded same-cause, same-repair decision; each source claim and
its verification obligations remain distinct.

Before finalizing the active run, use `audit-code consolidate-findings --from <path>`
only for a reviewed same-cause, same-repair decision. The JSON records a
`decision_id`, `decided_by`, a `reason`, and at least two `sources` with exact
`answer_id` and `finding_id` values from current accepted answers. Stale or
overlapping decisions are refused. This does not rewrite a finished report.

`audit-code resynthesize` regenerates Markdown only while the current question
plan and working report still own the promoted v2 machine report. It leaves
the machine JSON unchanged and requires any explicit input to match it exactly.
After rollover, retained Markdown is left intact together with its charter
and process feedback evidence.

A reported observation should say what actually ran and under what conditions.
Analyzer findings are leads, not proof that a particular behavior occurred.
Report cases you could not observe as unmeasured or inconclusive. A copied log,
an old source key, or a reviewer assertion cannot stand in for a bound execution
receipt. Accepted question answers remain in the ledger; do not edit or delete
them to hide disagreements.

A completed audit keeps `.audit-tools/audit/`: the next `next-step` rolls it
over, keeping the derived work (so only what changed is reviewed again) and the
session intent file below, and deleting everything that belonged to the finished
run — the analyzer policy file below included, so each audit asks its analyzer
questions again.

`audit-code cleanup` removes `.audit-tools/audit/` only when nothing in the
directory is still owed to the host: the persisted run is `not_started`, or it
is `complete` and every artifact promotion archives is already one level up.
Active or blocked runs are refused, and so is a complete run whose report is not
fully promoted — that directory holds the only copy. All three refusals are
waived by `--force`. A directory with no `audit_state.json`
marker is refused whether or not `--force` is supplied: `--force` waives the
evidence about a run's STATUS, never the evidence about its IDENTITY, and the
verb will not delete a directory it cannot prove is an audit run. `--dry-run`
previews the decision.

## Repository intent and analyzer policy

Every ordinary `audit-code` run prepares evidence before asking whether to
continue with an audit:

1. `analyzer_selection` inventories the admitted source and its build and CI
   configuration. Select the relevant registered candidates and identify
   suitable repository-specific checks. This decision is not execution or
   installation consent.
2. The selected checks run under the current run's permissions.
   `analyzer_calibration` asks the orchestrator to verify signal quality and
   coverage, fix or tune what it can, and rerun only affected tools on the
   frozen source. The step exposes the graph and an import command for
   authorized supplementary checks. Unresolved gaps stay in the evidence.
3. At `confirm_intent`, either stop with the analyzer results, calibration
   record, and queryable graph, or confirm scope and lenses and continue.
   Stopping does not write an intent checkpoint or mark an audit complete.
   A subsequent continuation reuses the same evidence while it is current.

The one repository session-intent file is:

```text
.audit-tools/audit/session-config.json
```

It is optional. Absence means the strict defaults below; a present file with an
unknown key or invalid value fails closed.

```json
{
  "review_mode": "attended",
  "observability": "standard"
}
```

`review_mode` accepts `attended` or `autonomous` and never authorizes audit-tools
to launch semantic work. If unattended preparation reaches a remediation choice,
findings remain open and the run waits for an explicit selection. A finding's
description does not authorize an edit. `observability` accepts `standard` or
`verbose`.

External-analyzer choices for the current audit live separately at:

```text
.audit-tools/audit/analyzer-policy.json
```

That strict artifact retains `analyzers` resolution choices across the
continuations of one audit, not standing permission to install or run
analyzers; the next audit's rollover deletes it. Grants and declines apply only to the
current audit, recorded in its tool-owned `run-consent.json`. Resume keeps that
run's decisions; a fresh run asks again. Legacy `analyzer_consent` entries are
ignored as authorization. Transient consent tokens are never persisted.

Audits leave source bytes unchanged by default. Formatting requires explicit
per-run `next-step --auto-fix` approval. Formatters edit only the frozen audit
snapshot. `auto_fixes_applied.json` stores suggested replacements with exact
base64-encoded bytes and the original and formatted SHA-256 hashes. On completion,
look for the run's local copy in `.audit-tools/archive/<run-id>/formatting-proposals.json`
(or in the equivalent archive beside the output for a custom artifacts directory).
The archive contains source bytes: keep it local, and do not commit or share it.
Inspect and apply proposals separately to a matching revision; the audit never
writes back to the live checkout. Once `--dry-run` is selected, formatting
stays disabled for the rest of that run, even when later continuations omit it.

## Remediation control and verification

From the target repository, the host can use:

```bash
remediate-code next-step --plan-only
remediate-code pause
remediate-code resume
remediate-code cancel
```

Plan-only completes planning and persists a pause before implementation dispatch.
Pause preserves the current phase, accepted work and workload binding; resume
continues from that live state. Cancel is terminal for the current run and
preserves its work and diagnostics. Follow the emitted continuation after each
command; pause and cancel are not cleanup commands.

Remediation planning and plan review can query dependency links on demand. A matching
audit graph is reused, including the compact copy retained when the audit is
cleaned up. If that graph is missing or its source bytes have changed, remediation
builds a native graph using the same extractor. Links guide source inspection;
they do not replace verification. This handoff does not require a host-local
Codebase Memory index to survive the audit.

Remediation runs the target repository's declared build, typecheck, lint and test
commands at verification boundaries. If no executable verification is available,
the workflow asks for a command or a stop instead of reporting success. An approved
`next-step --verification-command <command>` supplies the test command without
silently dropping other declared checks.

To request independent per-result contract conformance review, set
`conformance_review: true` in the confirmed intent checkpoint before the first
implementation handoff. It is off by default. The tool binds that choice to the
run. In ordinary ingestion, landed and no-change results pass structural
checks and bound independent review before required tests are run. A passing
review never replaces those tests; the tool rechecks the binding afterward.
Changed result or contract content invalidates the review.
Insufficient evidence requests repair; unavailable independent review pauses.
Accepted review declarations survive closeout in the outcomes and report.

For one release with independent fixes, give each unit focused test commands,
omit optional phase ordinals, and let native close run the full suite after
the fixes have been merged and accepted. An explicit phase boundary can run
its own checks. A previous external suite log, even one naming the merged
commit, cannot substitute for native close verification.

Close actions run required checks in a clean checkout of the tree being
delivered. They do not reuse ignored inputs from the original checkout.
Locked npm dependencies can be restored from the local cache with lifecycle
scripts disabled; if a required check cannot run there, the action is withheld.
Publish and custom commands run in that same checkout, which is removed
after close. A report-only close can describe checks in the current working
checkout; it does not authorize delivery.

## Generated deliverables

The machine contracts are authoritative:

```text
.audit-tools/audit-findings.json
.audit-tools/remediation-outcomes.json
```

Their Markdown reports are renders. Run `audit-code validate` after manual
artifact recovery and before treating an interrupted audit as complete.

The `.audit-tools-visibility` file is an artifact-retention declaration, not a
hosting or access setting. When generating the managed ignore rules, `track`
(alias `private`) keeps the generated reports and machine deliverables eligible
for Git tracking while ignoring most working artifacts. `ignore` (alias
`public`) ignores the runtime tree, including deliverables. An explicit
visibility override or `AUDIT_TOOLS_REPO_VISIBILITY` takes precedence over the
file. Editing the declaration alone does not change the hosting platform,
rewrite existing ignore rules, or untrack files already in Git. Check the
checkout's effective ignore rules before adding generated files.

## Windows notes

Run the wrapper from the repository root when possible. Runtime validation
handles package-manager shims such as `npm`, `npx`, `pnpm`, and `yarn` through
the Windows command shell. A `not_confirmed` runtime result may still be an
environmental failure when a project command starts but cannot write its build
output.
