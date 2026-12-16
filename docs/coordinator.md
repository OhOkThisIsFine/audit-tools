# Coordinate a functional review

The coordinator tracks a static review against immutable source. Two readers
write ordinary explanations independently. A separate assessor decides which
calculations their answers actually support. The host checks citations,
joins the evidence to specific units, finds the remainder and dispatches
follow-ups. It never runs the target.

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

## How to respond

Requests carry a `requestId`, `phase`, public task and settings, instructions,
focus path, source files and any question. Always copy the request ID.
The coordinator binds it to this session, packet and prior accepted history.

**Read and check.** Explain how the assigned code behaves, follow assumptions
to the last observable effect and try a case that could disprove the result.
Use one explanation for related lines. Cite the relevant source in the same
paragraph. The host tracks membership and IDs. No per-line form is required.

```json
{
  "requestId": "<from request>",
  "text": "With count zero, the negative offset is zero. The returned copy contains every entry. A count of one keeps only the final entry. [recent.js:1-3]"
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

**Assess.** Independently check the two accounts against the source.
The request includes zero-based arrays of paragraphs named `read` and
`check`, unresolved line ranges, and non-line units as `[id, kind, label]`.
The following example illustrates a partial decision.

```json
{
  "requestId": "<from request>",
  "facts": [{
    "read": 0, "check": 0,
    "conclusion": "Both calculations show that -0 starts slicing at the beginning, including on a nonempty list.",
    "lines": [[2, 2]],
    "finding": "Requesting zero entries returns the whole list."
  }],
  "leads": [{ "question": "What happens when the requested count exceeds the list length?" }]
}
```

Every fact references a paragraph from each response. The host checks the
intersection of their actual citations. Credit a line range only if both
accounts explain it. Explicitly list supported non-line units under `ids`.
Functions and expressions need their spans cited by both readers. A module
requires a separate judgment about interaction and state. Crediting an
enclosing unit grants no credit to its children or vice versa. A finding
needs shared source evidence. Preserve separately correctable claims.
For a decisive answer to the assigned question, include `answers: true`
on a fact citing all assigned paths. A new lead can reference `read`,
`check` or both to flag an unresolved paragraph. Every paragraph must
participate in a fact or a lead.

## Completion and recovery

Check `complete` even if the command succeeded. It means the supplied
inventory has current checked evidence, there are no recorded scope gaps,
and all recorded questions have answers. The status includes counts by kind,
the missing units, decisions, links back to calls, findings and outstanding
questions. A successful comparison can record a verified finding while the
rest of the review is incomplete.

`sharedEvidence` groups zero-based finding indexes that cite the same line.
Use it to compare possible duplicates. Two distinct issues can share a line,
so the coordinator preserves both records. A count of findings is not a count
of distinct defects.

- A work item starts at a file. Additional source is available on request.
  Readers must pursue dependencies beyond their starting module. A reader's
  initial complete file and the path list must fit the worker interface.
  Report truncation as a failure.
- The host enumerates physical lines in all text files, including blank
  lines and a final unterminated line. It inventories modules per file and
  uses the TypeScript parser for JS/TS declarations, executable bodies,
  control transfers and expressions. Columns in syntax labels count UTF-16
  code units. Syntax gaps, unsupported file formats and Git exclusions
  remain visible and prevent completion. A logical responsibility spanning
  multiple files still depends on the reviewers identifying it.
- Missing units can join a scheduled follow-up that already needs the same
  file. Otherwise only residual spans are dispatched where possible.
  A stalled repeat and an unanswered lead are parked. With no work pending,
  use `coordinate retry --state review-dir` to reopen parked items when new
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
