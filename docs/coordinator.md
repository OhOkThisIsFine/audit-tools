# Coordinate a functional review

The coordinator tracks a static review against immutable source. Two readers
write ordinary explanations independently. A separate assessor decides which
calculations their answers actually support. The host checks citations,
joins the evidence to specific units, finds the remainder and dispatches
follow-ups. The assignment ends with findings and evidence. The coordinator
never runs or edits the target.

## Try a six-call example

Run from the checkout after installing dependencies. Use a new private
directory for each review.

```sh
node src/cli.mjs coordinate start examples/coordinator.json --state .audit-tools-review --worker examples/coordinator-worker.mjs
node src/cli.mjs coordinate status --state .audit-tools-review
```

The [scripted worker](../examples/coordinator-worker.mjs) recognizes only
[one published example](../examples/coordinator.json). Two readings identify
why asking for zero entries returns every entry. Comparing them opens a
question about oversized positive counts. A second pair and comparison settle
it. Expect one finding, one answered question, no missing units and
`complete: true`. Zero billed model tokens is accurate for this scripted
exercise. It says nothing about real model performance.

## Review your own snapshot

Supply a JSON object with a public task, optional shared settings and either
inline files or a repository and revision.

```json
{
  "task": "Check that the report includes every requested category.",
  "repository": "../project",
  "ref": "HEAD",
  "settings": { "model": "manual", "policy": "static", "tools": "none" }
}
```

Repository paths are relative to the input file. Use a full commit ID for
reproducible experiments. The first command resolves the revision and freezes
tracked text once. Inline input uses `files: [{path, text}]` in place of both
`repository` and `ref`. The state directory contains source, prompts and
review results. Keep it outside the target and private. Use one operator per
directory and the same coordinator version for the run.

```sh
node src/cli.mjs coordinate start input.json --state review-dir
node src/cli.mjs coordinate submit reply.json --state review-dir
node src/cli.mjs coordinate next --state review-dir
node src/cli.mjs coordinate status --state review-dir
```

Start prints the first request. Give just that request to a fresh reader.
Submit their JSON response to obtain the next request. Repeat in separate
contexts. The second reader does not see the first answer or the first
reader's file requests. Only the assessor gets both accounts. Use `next` to
recover the outstanding request and `status` to inspect progress without
dispatching. Neither needs a live target checkout.

For automatic operation, add `--worker /absolute/path/to/reviewer.mjs` to
start, submit, next or retry. This trusted Node entry runs once per request
in a fresh temporary directory with the operator's permissions and environment.
It must read one JSON request on stdin and emit one JSON response on stdout.
Honor the public settings, use a fresh context for each independent decision
and pass through all source exactly. No provider or external service is
selected automatically.

## Language coverage

Every supplied text file gets one module and one obligation per physical
line, including blank lines and a final unterminated line. An empty file
still needs a module judgment. The extension never removes a file from
scope. The coordinator builds extra checks where it understands the syntax.

| Input | Automatic checks |
| --- | --- |
| JavaScript, TypeScript, JSX and TSX | TypeScript parser for executable bodies, transfers and expressions |
| Python, Java, Ruby, Rust, Go, C, C++, PHP, Lua and shell | Tree-sitter grammars for bodies and individual constructs |
| HTML, CSS, TOML and JSON | Tree-sitter grammars for elements, declarations and values |
| SQL and SQL templates ending in `.sql.in` | PostgreSQL statement and routine spans plus independent review of their contents |
| Other text | Independent structure review |

Grammar selection uses file names, common interpreter lines and declarations
in ambiguous headers. These are hints. Columns in parser labels count UTF-16
code units. The status field `syntax` records the selected grammar, diagnostics
and whether independent inventory is required (`manual`). Inspect `missing`
to see what remains unchecked. A failed parse keeps recovered candidates.
Use a new directory for this protocol (journal version 3). Earlier journals
are rejected before replay. Keep the original tool version with old records.

**When a reader receives `structureRequired: true`**, include a short
`structure` object alongside the usual text. This applies to unrecognized
formats, SQL, parse problems and detected embedded languages. Explain the
file as a whole in a paragraph citing its full span. Use inclusive original
lines. This example assumes a two-line custom formula file defining `double`.

```json
{
  "requestId": "<from request>",
  "text": "Calling `double` with 3 => it returns 6 without changing state. [billing.rule:1-2]",
  "structure": {
    "kind": "source",
    "basis": "One rule with one arithmetic operation",
    "units": [["function", 1, 2, "double"], ["expression", 2, 2, "multiply by two"]]
  }
}
```

List executable bodies and distinct operations, including data that controls
behavior. Distinguish terms on the same line in their labels. For purely
passive text use `kind: "passive"`, an explanation in `basis` and `units: []`.
For uncertain structure use `kind: "unknown"` and retain any candidates.
If a full-file request instead invites `extraUnits`, optionally supply just
the tuples a successful parser might miss, such as a query in a string.

The second reader gets no hints from the first. The assessor receives
`structures` and separate slots for the combined candidates. Matching tuples
are shared. A one-sided candidate stays in scope. Assess the structure slot
only when both classifications agree, neither is unknown and both accounts
justify the inventory over the whole file. The host checks agreement and
the shared span. The assessor checks the substance, opens questions about
omissions and credits individual slots only with evidence from both accounts.

## How to respond

Requests carry a `requestId`, `phase`, public task and settings, instructions,
focus path, source files and any question. Always copy the request ID.
The coordinator binds it to this session, packet and prior accepted history.

**Read and check.** Explain how the assigned code behaves, follow assumptions
to the last observable effect and try a case that could disprove the result.
Use one explanation for related lines. Cite the relevant source in the same
paragraph. Write the calculation once as `case => effect` or use a right arrow.
Include a short verbatim term from the cited lines in backticks. Whitespace,
empty files and lines made entirely of backticks need no quoted term.
One accurate calculation may cover a group. Leave a question when a
required premise is unclear. You never need to produce a per-line receipt.

```json
{
  "requestId": "<from request>",
  "text": "At count zero, `slice(-count)` starts at zero => the copy has every entry. One keeps only the final entry. [recent.js:1-3]"
}
```

Use one-based inclusive lines, `[path:line]` or `[path:first-last]`.
Use line 0 only for an empty file. Separate paragraphs by blank lines.
Name any new leads in an optional `leads` array of objects with a neutral
`question` and optional `paths` from the frozen tree. A reader who needs
more source can send `{"requestId":"…","need":["other.js"]}` instead of an
answer. The same phase then receives an expanded packet. No work is
credited for that request. Use the original line numbers in `excerpts`.
Request the full file to expand a clipped interval.

### Interactions

The coordinator scans frozen text for file paths, settings, package names,
imports and qualified calls. It records one candidate `interaction` per
resolved directed file pair, with the first recognized use as a starting
point. Readers see `connections` as [use line, target path] and `consumers`
as [caller path, use line]. Request the other files with `need` when absent.
Trace further uses, aliases, dynamic routing, tests and missing effects
even when the inventory has no entry. The scan is a heuristic. For a
coincidental path reference, explain why the target has no effect.

Cite the use line and the relevant part of the target in the same paragraph,
with a source term from each. A term present on both sides can do double duty.
For example, `render` receives an empty list => no heading is emitted.
[page.txt:2] [template.txt:8-10]. The host checks the two readers share
cited evidence on each side. A missing interaction stays open and receives
both files in a subsequent assignment.

### Assessment

Compare both accounts with the source. Check each selected operation and
its exceptions. Evaluate whole functions over all their exits and whole
modules over their observable interactions and state. Group only selections
supported by the same calculation. The packet contains zero-based paragraph
arrays `read` and `check`, remaining line ranges and `units` in the form
`[slot, kind, label]`. A partial assessment could return

```json
{
  "requestId": "<from request>",
  "facts": [{
    "read": 0, "check": 0,
    "conclusion": "Negating zero => slicing begins at the start and copies every entry.",
    "lines": [[2, 2]],
    "slots": [[2, 4]],
    "finding": "Requesting zero entries returns the entire array."
  }],
  "leads": [{ "question": "What happens when count exceeds length?", "read": 0 }]
}
```

Use inclusive one-based `lines` and inclusive zero-based `slots` from
**this packet**. A single slot is `[[3,3]]`. Combine runs in sorted,
disjoint ranges. The next assignment can renumber them. Omission leaves
the item open. The host validates each member before granting any credit.
A function needs its whole span cited by both readers. Parent credit
never fills child slots. Each paragraph must appear in a fact or lead.
Separate independently correctable claims.

The two accounts and the assessor’s conclusion must give a concrete
case and effect for credit. Source terms must appear in the shared
evidence. The host rejects conflicting explicit scalar results for the
same literal case. Other disagreements require judgment. If the accounts
differ, ask a deciding question in `leads` and leave disputed work open.
A lead can reference either or both paragraph indexes to identify affected
facts. Without indexes the coordinator conservatively includes all facts
from that decision.

### Answering and revisiting questions

Only assessors see `premises`, answers to prerequisite questions in
`children`, and any changed claims in `reconsider`. Keep readers blind.
An answer needs shared evidence with a source term on each nonblank
`assigned` path. Mark one decisive fact with `"answers":true` and explain
the consequence for the original reasoning in its conclusion.

- Use `"impact":"holds"` when all premises survive.
- Use `"impact":{"reopen":[0,2]}` if premises 0 and 2 change. Index the
  assessor’s `premises` array. The coordinator withdraws their credits
  and any associated findings immediately. It waits for sibling questions
  and sends the affected work for a new independent review. The historical
  decisions remain in the journal.
- Withhold the answer if blocked. Raise neutral subquestions as needed.
  A new subquestion, including one in the readers’ `raised` list, must be
  resolved before the parent can close. An answered child returns to
  the parent comparison. A repeated child under the same parent reuses
  that answer. Without new information the question parks for retry.

## Completion and recovery

Check `complete` even if the command succeeded. It means the supplied
inventory has current checked evidence, there are no recorded scope gaps,
and all recorded questions have answers. The status includes counts by kind,
the missing units, decisions, links back to calls, findings and outstanding
questions. Inspect `inventoryComplete`, `dependenciesReconciled`, `reopened`
and the separate delivery record. A successful comparison can record a
verified finding while the rest of the review is incomplete.

`sharedEvidence` groups zero-based finding indexes that cite the same line.
Use it to compare possible duplicates. Two distinct issues can share a line,
so the coordinator preserves both records. A count of findings is not a count
of distinct defects.

- A work item starts at a file. Additional source is available on request.
  Readers must pursue dependencies beyond their starting module. A reader's
  initial complete file and the path list must fit the worker interface.
  Report truncation as a failure.
- Git exclusions such as binary or invalid UTF-8 content stay visible and
  block completion. Unresolved structure also blocks completion. Parsers
  and readers can miss constructs. Responsibilities spanning multiple files
  still depend on the reviewers identifying them.
- Missing units can join a scheduled follow-up that already needs the same
  file. A combined pass that makes no progress on its attached items
  sends them to a dedicated pass. Excerpts include enclosing function
  or operation context when available. Only `remaining` is up for credit.
  A stalled dedicated pass and an unanswered lead without children park.
  With no work pending, use `coordinate retry --state review-dir` when new
  evidence or another reader is available. A changed target needs a new run.
- A worker error can return `{"requestId":"…","error":"reason","usage":{}}`.
  Failed dispatches remain pending. An automatic run can continue independent
  work. Resume with `next --worker …`. If interrupted between dispatch and
  acceptance, reconcile the provider receipt and submit its reply manually.
  The status marks this condition as `dispatchUncertain`.
  If the result is lost, submit an explicit failure with known usage.
  Old or duplicate IDs cannot consume a new assignment.
- The snapshot and numbered journal replay the accepted results. This
  catches accidental edits and stale replies. The operator controls the
  records. The delivery boundary is the request handed to a worker.
  A script that privately clips the prompt, reuses prior answers or rubber
  stamps a judgment violates the contract. The host cannot measure attention,
  prove an explanation true, or enumerate questions nobody identified.

## Delivery and overhead

Ordinary replies need no proof fields. The coordinator records each
handoff in `calls[].dispatch`, including source ranges, packet digest,
channel, outcome and any observed fresh worker process. The host can wrap
a normal reply in an optional envelope at the model input boundary.

```json
{
  "reply": { "requestId": "<from request>", "text": "<normal response>" },
  "receipt": {
    "contextId": "<fresh context identifier>",
    "inheritedHistory": false,
    "truncated": false,
    "packetDigest": "<lowercase SHA-256 of UTF-8 JSON.stringify(request)>"
  }
}
```

The trusted host supplies these fields outside the model’s output. Report
only what the host observed. A clipped, inherited, reused, malformed or
mismatched receipt leaves the phase unfinished and records a failed attempt.
`delivery` counts host reports, unknowns, manual and automatic handoffs and
observed fresh processes. A fresh process cannot attest to model history.
Missing receipts stay unknown. Submit actual worker failures so they remain
in the record. A rejected manual edit without a receipt is not a dispatch.

`responseBytes.readers` measures UTF-8 text from completed readings.
`assessments` measures the compact JSON facts arrays. `selections` is the
portion attributable to paragraph indexes and line and slot fields. These
are transport diagnostics. Use provider `usage` for token comparisons.

## Benchmark participant

Use `src/coordinator/adapter.mjs` as a Node adapter in the
[benchmark contract](benchmark.md#add-a-participant). Resolve the adapter
path relative to the suite. Set `AUDIT_REVIEW_WORKER` to the absolute path
of a trusted reviewer. Optionally set `AUDIT_REVIEW_RUNS` to an existing
private directory for a fresh journal per attempt. Omit it for an in-memory
run. Only public input files reach the participant. Check the benchmark's
separate exclusions before drawing conclusions about repository coverage.

The adapter exports claims, unresolved work and metered usage. It reports a
worker failure as a failed attempt. Detailed evidence stays with the operator.
Every response, including a request for context or an error, can provide the
benchmark's `usage` counters. The report's `metering` separates complete
totals, measured subtotals, missing counts and costs by phase. Missing
measurements never become zeros. Include comparison and retries when
evaluating the cost of verification.
