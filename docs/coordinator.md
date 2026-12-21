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
directory and the same coordinator version for the run. For many assignments,
use [persistent manual review](#persistent-manual-review). For separate
one-shot commands, use the following sequence.

```sh
node src/cli.mjs coordinate start input.json --state review-dir
node src/cli.mjs coordinate submit reply.json --state review-dir
node src/cli.mjs coordinate next --state review-dir
node src/cli.mjs coordinate progress --state review-dir
node src/cli.mjs coordinate status --state review-dir
```

Start prints the first request. Give just that request to a fresh reader.
Submit their JSON response to obtain the next request. Repeat in separate
contexts. The second reader does not see the first answer or the first
reader's file requests. Only the assessor gets both accounts. Use `next` to
recover the outstanding request, `progress` for counts and `status` for the
full report. Neither progress command dispatches work. Separate commands
reopen the frozen journal each time.

For automatic operation, add `--worker /absolute/path/to/reviewer.mjs` to
start, submit, answer, next or retry. This trusted Node entry runs once per request
in a fresh temporary directory with the operator's permissions and environment.
It must read one JSON request on stdin and emit one JSON response on stdout.
Honor the public settings, use a fresh context for each independent decision
and preserve the original source and its coordinates. No provider or external
service is selected automatically.

## Persistent manual review

Run one trusted host per journal. Keep its stdin and stdout private.
For a host with two independent reviewer slots, start a new journal with

```sh
audit-tools coordinate serve input.json --state review-dir --jobs 2
```

The coordinator parses the snapshot once and keeps the review in memory.
It sends one JSON line immediately. Send one JSON object per line on stdin
and read one response per command in the same order. Close stdin to stop.
The initial response and every refill include `requests` and `progress`.
`requests` contains only newly reserved assignments. Capacity defaults to
one and includes previously outstanding work.

1. Give each fresh reviewer **one complete request in its first turn**.
   Include the instructions and all evidence directly. Keep the host stream,
   other packets, status, receipts and journal outside that context.
2. Bind private tools to that request ID in the host. Batch related source
   questions. Return only that reviewer's source or validation response.
3. Submit the reply directly when ready. Dispatch new packets from that
   same response. No separate lint, polling or next-assignment call is needed.
   A reviewer may still ask for more evidence or leave unsupported work open.

| Example command, one per line | Result |
|---|---|
| `{"op":"source","requestId":"ID","queries":[{"paths":"orders"}]}` | Private `files` containing [matching paths and directory groups](#private-source-lookup). |
| `{"op":"source","requestId":"ID","queries":[{"paths":"orders"},{"symbol":"total"}]}` | Private `paths` with matching names and `files` with the requested source. |
| `{"op":"source","requestId":"ID","queries":[{"symbol":"total"},{"callers":"total"}]}` | Private `files` with [source matches](#private-source-lookup). A list of exact path strings returns whole files. |
| `{"op":"validate","value":{"requestId":"ID","text":"..."}}` | Check the active reviewer's draft. Success returns `ok` and `requestId`, plus `remaining` for detected omissions. |
| `{"op":"submit","value":{"requestId":"ID","text":"..."}}` | Record a reply or [host envelope](#delivery-and-overhead). Return `submission` with the outcome, then refill. |
| `{"op":"answer","value":{"requestId":"ID","answer":"..."}}` | Record operator clarification and refill. |
| `{"op":"retry"}` | Reopen parked work once pending work is settled, then refill. |
| `{"op":"claim"}` | Fill free slots only. |
| `{"op":"next","requestId":"ID"}` | Recover one outstanding `request` by ID. |
| `{"op":"progress"}` | Return `progress` without dispatch. |
| `{"op":"report"}` | Return the complete `report` for a checkpoint or final review. |

**Corrections and costs.** A rejected plain draft or manual edit returns
`ok:false` with `error` and the request ID when known. Send only those
diagnostics back to the same reviewer. Correct the indicated zero-based
paragraphs, facts or leads and return the complete reply. Validation neither
records a call nor grants credit. Include usage for all turns in the final
attempt. Report actual failures and submit host receipts even if the attempt
failed. A recorded attempt returns `ok:true` even when `submission.outcome`
is `failed`. Its ID is retired. Any retry requires a fresh context.

During a follow-up, distinguish assigned cases and outstanding coverage
from background evidence. Keep supporting reasoning in the relevant
case paragraph. Check all contrary evidence. Escalate material
uncertainty, including new issues that could change the result. Avoid
turning a demonstrated outcome into another question. An `alongside`
assignment also requires the complete first reading of its focus file.

For readers, `remaining.lines` gives uncited ranges and `remaining.functions`
lists assigned bodies lacking a continuous citation within one paragraph.
`remaining.interactions` gives pairs of use line and target path still
missing a joint citation. Only this reader's own paragraphs count. In
an `alongside` assignment, case paragraphs cannot also earn source credit.
Check each omission against the source before changing the draft. A citation
cannot establish correctness on its own. An unresolved issue stays open.

For assessors, check any `remaining.lines` and `remaining.slots` against
the two calculations. Each list gives inclusive ranges in this assignment.
They identify omissions even when selected facts overlap. Correct an oversight
only if the evidence justifies it. Leave unsupported items for fresh review.
When possible, `remaining.candidates` groups omitted ranges by the
zero-based indexes of facts in the current draft that could support them.
For example, `{"facts":[0,3],"lines":[[8,10]],"slots":[[4,4]]}` points
to facts 0 and 3. Compare each fact's `read` and `check` paragraphs and
the cited source. Check the actual behavior and contrary evidence before
selecting any range. A candidate can pass the mechanical checks even when
neither explanation establishes that behavior. Nothing is selected
automatically. Omissions without candidates stay in the full lists.
Questions can remain open even when every slot is selected.

For new journals a routine accepted manual submission returns four counts
in `progress`. Retire `submission.requestId` and add the newly returned
requests. `active` counts all remaining reservations including new ones,
`calls` counts recorded attempts, `parked` counts parked assignments and
`waiting` counts owner questions. With no new requests and positive
`active`, wait for the other reviewers.

Expect full progress at startup, on claim, answer, retry, failure,
reconciliation, a new or merged owner question, or when nobody is active.
On a lost response or count mismatch, send `{"op":"progress"}` before
dispatching anything else. This always returns full progress. Inspect
`progress.outstanding`, `questionsForUser`, `parked` and `complete`.
Progress includes coverage by kind, counts for calls, failures, decisions
and findings, and the completion flags. Request the full report for evidence,
missing units, usage and provisional decisions.

**Recovery.** On interrupted output, a disk error or a competing writer,
stop dispatching and reconcile reservations before retrying. Reopen with
`audit-tools coordinate serve --state review-dir --jobs 2` using the same
capacity or the current available pool. Omit the input file. Recovery replays
the journal and preserves outstanding IDs. Match these to running work.
Use `next` only to recover a lost packet. Never pay for a second copy of
an outstanding assignment. An uncertain automatic dispatch blocks manual
claims until reconciled. After submitting the last such result, use `claim`
to switch to manual review.

For an in-process host, reuse `openSession` and call `session.progress()` or
`session.report()`. A callback can use `lookup.validate(reply)` during its
own invocation. A Node worker can use `await validateReply(reply)` imported
from the same module as `readSource`. Both return true or throw with the
coordinator's diagnostics. The final submission repeats the checks.

## Parallel review and scope

Check `audit-tools coordinate --help` for `--jobs` before using the installed
commands below. With an older install, use `node src/cli.mjs` in place of
`audit-tools` from this checkout. Keep the same revision for the entire run.

Set `--jobs N` to the number of independent reviewers the host can keep
running. Set `N` from the available capacity and provider limits. For example,
a host with two free reviewers can run both accounts at once.

```sh
audit-tools coordinate start input.json --state review-dir --jobs 2
audit-tools coordinate submit reply.json --state review-dir --jobs 2
audit-tools coordinate next --state review-dir --jobs 2
audit-tools coordinate next --state review-dir --request ID
```

Use one coordinator for the directory. Dispatch every entry in `requests`
into a separate context. Keep submissions serialized and accept replies
in any order. Each submission fills available slots immediately. The
`outstanding` list includes earlier reservations and the newly returned
ones. Never dispatch a second copy. An empty `requests` array can mean
the host is full or an assessor still needs an account. Once no requests
remain the command returns the report. Inspect `complete` and `parked`.

Use `status` to inspect reservations after an interruption. Match the IDs
to work already running. Recover one exact packet with `next --request ID`.
The same ID stays valid when another reviewer finishes. A failed attempt
or an explicit request for an expanded packet gives that role a new ID.
Without `--jobs` manual commands show one packet at a time.

With `--worker`, the coordinator starts independent processes, fills a
vacated slot as soon as a reply arrives and serializes only the journal
writes. The default concurrency is Node's `os.availableParallelism()`.
Override it with `--jobs` to reflect the actual reviewer pool. A slow
reader delays its own assessment. Other files and independent follow-ups
can continue. A failed role can be retried on the next run.

When switching modes, finish all outstanding reservations first. If a
`submit` or `answer` records progress while other reservations prevent the
switch, it returns status. Keep the recorded result and submit only the
remaining replies. Once `outstanding` is empty, use `next --worker SCRIPT`
or `next --jobs N` to continue in the new mode.

### Private reviewer tools

In a persistent manual host, call `session.reviewer(requestId)` once for
each active manual reservation. Bind its methods to just that reviewer.
Keep the same instance for the duration of that review. This keeps the
journal private and avoids a full replay per draft.

| Method | Result |
|---|---|
| `reviewer.read()` | The complete assignment with original line numbers, explicit checklist slots, use sites or numbered accounts. |
| `reviewer.read(section)` | One section of that same assignment or one indexed file's delivered spans. |
| `await reviewer.targets()` | Candidate target definitions in one private reader lookup. Inspect aliases and expand surrounding code as needed. |
| `await reviewer.source(queries)` | A numbered lookup, including complete rereads and expanded filename results. |
| `await reviewer.expand(paths)` | Fetch whole files and print only lines missing from earlier returns on this instance. Use `source(paths)` if earlier output was clipped or needs rereading. |
| `await reviewer.validate(draft)` | Check the current draft with its original ID. Returns true or throws diagnostics. Submission is separate. |
| `await reviewer.inspect(draft)` | Validate once and return the same omission and candidate preview as the manual `validate` command. A custom validator that only returns true supports omissions alone. |

The complete display concatenates `brief`, `source`, `accounts` and
`checklist` in order. A host can deliver these separately and revisit
only the part the reviewer needs. Read every section. Reader packets
have no accounts. In an assessment, `expression@7` or `function@7`
puts the source line in the heading. The last two numbers in each row
are the inclusive column range. The first number is always the slot.

Use `source:2` to reread the spans already supplied for file 2. The
lookup-only list gives file numbers, total line counts and paths with
no delivered lines. Use private lookup to inspect them. A section read
remembers only source returned by that call. If the host clips output,
reread the affected section or request the source explicitly.

For a Node worker, import `createReviewer` from
`audit-tools/src/coordinator/reviewer.mjs` and call `createReviewer(request)`.
For an in-process callback use `createReviewer(request, lookup)`. Preserve
the original packet for the delivery receipt. Send one representation to
the reviewer and verify delivery at the model boundary. A formatted view
normalizes line endings for display. The packet retains the exact source.

The trusted host can also use these commands with a single saved packet.
Pass only the output to the active reviewer. The first command works offline.
For clipped displays, use `--bytes` and the reported `--offset` as for
`view`. The commands with `--state` require an outstanding manual reservation.
They use the same private source selectors as `source`. The standalone
draft check reopens the journal. Prefer the persistent tool for repeated calls.

```sh
audit-tools coordinate read packet.json
audit-tools coordinate read packet.json --section accounts
audit-tools coordinate read packet.json --section source:2
audit-tools coordinate read packet.json --state review-dir --targets
audit-tools coordinate read packet.json --state review-dir --find total
audit-tools coordinate read packet.json --state review-dir --validate draft.json
```

### Compact evidence for one reviewer

The CLI, callbacks and Node workers receive compact requests directly.
Pass one request to each fresh reviewer. For a batch, separate the members
of `requests` first. Keep the batch, journal, other packets and prior
answers out of the reviewer's context.

For JSON delivery, send the complete request in its original key order. The task, settings
and supplied source come first, so independent requests can have identical
leading text even when their instructions and request IDs differ. File
indices stay fixed. Keep the host's direction to treat source as evidence
ahead of the JSON. Avoid prepending a unique ID or sorting the keys. The
coordinator shares no conversation history or model state. Whether a host
can reuse identical input prefixes depends on its model and configuration.

The request includes instructions, task, excerpts, questions, original
slot numbers and all other review fields. Each reader receives every line
of its supplied files, direct connections and known consumers. Look beyond
these links for unrecognized callers, tests or contrary evidence.
`catalog.count` counts all frozen paths including supplied and skipped
files. `catalog.directories` gives `[prefix, direct file count]` pairs. An
empty prefix names the root. Use [private search](#private-source-lookup)
to find exact names or list the entire inventory.

For each `connections` entry, organize evidence around the original use
line and target. Keep both citations with the calculation. When available,
`anchors` rows contain a zero-based connection index and candidate
`[name, first, last]` definitions. These come from identifiers in the focus
and named definitions in the frozen target. Names can be ambiguous, and
some aliases, dynamic calls or unsupported languages have no match.
Check the actual target privately. Coordinates alone grant no evidence.
Each reader independently chooses cases, interpretation and extra source.

Only the assessor sees both readings. Its view includes the full focus
when supplied, all assigned and raised files in the packet, and the union
of the supporting lines cited by **either** account. Overlapping and
adjacent ranges appear once. Every supporting file remains indexed, even
when neither reader cited it. Inspect the surrounding control flow, other
callers and contrary evidence before judging. Expand any relevant files,
including uncited ones, via private source lookup below. If evidence is
unavailable, leave unsupported judgments open.

After both readings are sealed, optional `pairs` rows map a list of read
paragraph indexes to a list of check paragraph indexes. Each combination
shares one or more cited lines. More shared paths appear first, with ties
in paragraph order. Open observations and incompatible assigned cases
stay out of the suggestions. Inspect both accounts in full. Confirm the
same case and effect, keep disagreements open and account for every
paragraph. No pairing, credit or resolution is automatic.

Each file has a zero-based `index`, original `path`, physical line count
`lines` and `spans` of `[first, last, text]` with original line endings.
An empty span list with positive `lines` means the source is available
on demand. For a saved request, use `view` to page or select already
delivered text. For example, the second command below requests lines
12 through 24 and line 38 of file 1 plus all of file 2.

```sh
audit-tools coordinate view packet.json
audit-tools coordinate view packet.json 1:12-24 1:38 2
```

Use the actual indexes and one-based inclusive lines in the packet.
Selections return just the request ID and selected files. If any requested
line is missing the entire selection fails. Use `source` to expand by path.

There is no default output limit. If the transport imposes a byte limit,
add `--bytes N` with the host's measured allowance. While more data remains,
stderr gives `--offset N` for the next call. Repeat the same command with
that offset and concatenate stdout bytes in order before parsing JSON.
Pages end at UTF-8 character boundaries. Recover any clipped output before
reviewing or recording delivery.

When updating a worker, read `files[].spans` in place of `files[].text`,
`catalog` and path search in place of `available` or `directories`, and
`checklist` in place of the numbered `units` array. The same change
applies to `remaining.checklist`. A saved older packet still retains its
own filenames and numbering when opened with `view`. Use the complete compact
request for the receipt digest. A selection alone cannot attest to full
delivery. In the journal, `calls[].paths` includes indexed files while
`calls[].dispatch.ranges` counts the spans and subsequent source delivered
to that role. Neither indexing nor expanding a file grants coverage.

### Private source lookup

Keep each reviewer in its own context while following calls and assumptions.
Give it access through the trusted host. Start with a specific question and
batch related lookups together. Expand to the surrounding logic or full file
whenever omitted context could change the answer. Never expose the journal
to reviewers. For manual review the host supplies that reviewer's outstanding
ID and relays only the result.

```sh
audit-tools coordinate source --state review-dir --request ID --paths
audit-tools coordinate source --state review-dir --request ID --paths orders tests/
audit-tools coordinate source --state review-dir --request ID --symbol total
audit-tools coordinate source --state review-dir --request ID --callers total --context 2
audit-tools coordinate source --state review-dir --request ID --find 'total' -- lib/orders.ts
audit-tools coordinate source --state review-dir --request ID --enclosing 19 lib/orders.ts
audit-tools coordinate source --state review-dir --request ID --lines 15-23 lib/orders.ts
audit-tools coordinate source --state review-dir --request ID --query queries.json
audit-tools coordinate source --state review-dir --request ID -- path/to/file another/path
```

Pass `--paths` alone to list every authorized path in frozen order. Add
case-sensitive literal substrings to match any of them. Use `--` before
terms starting with a hyphen. Only readers can search the whole snapshot.
Assessors can search their indexed files. Listing a name delivers no source, authorizes no citation
and adds no file to the assessment.

The CLI and the `files` field of a `serve` path response mix full strings
and `[prefix, names]` groups. For example, `["main.js",["lib/orders/",["add.js","tax.js"]]]`
expands to `main.js`, `lib/orders/add.js` and `lib/orders/tax.js`, in order.
Concatenate the prefix including its slash with each name. Only consecutive
siblings that take fewer UTF-8 bytes in compact JSON get grouped. An empty
result is `[]`. File and line lookups keep their original shapes.

Node workers using `await readSource([{paths:''}])` or
`await readSource([{paths:'orders'}, {paths:'tests/'}])`, callback lookups
and `session.source` still receive exact path strings without duplicates.
Adapters can convert either way with `compactPaths(paths)` and
`expandPaths(rows)` from `audit-tools/src/coordinator/paths.mjs`.

For one round trip, mix name searches with source selectors or exact file
strings in a single `--query` file, `serve` command or worker call.
For example, to discover tests while reading a known entry point and
looking up a function, save this array as `queries.json`.

```json
[{"paths":"tests/"},"lib/entry.ts",{"symbol":"total","path":"lib/orders.ts"}]
```

A mixed request returns `{paths,files}`, plus `ok:true` in `serve`.
`paths` follows the same grouping rules as a name search on that channel.
Name matches never select or restrict source. `files` contains the explicitly
requested whole files in first-request order, then merged source ranges
for other files. Either result can be empty. An invalid selector or
unauthorized file rejects the entire call without recording any reads,
even if another selector asked for that whole file.

Standalone queries retain their array results. For a source-only query file,
use selector objects such as the following.

```json
[
  {"symbol":"total","path":"lib/orders.ts"},
  {"callers":"total","context":2},
  {"find":"subtotal"},
  {"path":"lib/orders.ts","enclosing":19},
  {"path":"lib/orders.ts","start":15,"end":23}
]
```

Line numbers are one-based and inclusive. A line range or enclosing query
needs a path. Other selectors search all permitted paths unless you specify
paths. Each selector accepts optional nonnegative `context` lines on either
side. Results are `{path,start,end,text}` in original coordinates, with
original line endings. Overlapping or adjacent hits in one batch appear
once. A bad range or inaccessible path rejects the entire batch.
For out-of-bounds ranges the diagnostic lists the affected paths, their
line counts and the requested ranges together.

`symbol` returns indexed function bodies by name. `callers` returns candidate
call expressions by name. `enclosing` returns the innermost indexed body
containing a line, or the line itself. Indexes cover recovered syntax in
the review inventory. Support varies by grammar. SQL has definitions only.
An unrelated method can match, while aliases, dynamic dispatch, parse gaps
and files outside the selected review scope can hide matches. Verify the
binding. An empty result cannot establish absence. Use case-sensitive
single-line literal `find` across permitted frozen text, including comments
and skipped files, and follow the evidence beyond the index.

For a Node worker with the package installed locally, use the helper in the
same worker invocation.

```js
import { readSource } from 'audit-tools/src/coordinator/lookup.mjs';
const hits = await readSource([{ symbol: 'total' }, { callers: 'total' }]);
const files = await readSource(['path/to/file']);
const combined = await readSource([{ paths: 'tests/' }, { symbol: 'total' }]);
```

With a global install, import the helper by its installed file URL. In
programmatic `session.run((request, lookup) => ..., capacity)`, call
`lookup(queries)` directly. Manual hosts can use `session.source(requestId, queries)`.
All three accept the same query array or a list of exact paths for complete
`{path,text}` files. Readers can look up any frozen path. For assessors,
both search and expansion are restricted to paths indexed in their request.
The other reader sees neither requests nor results.

The coordinator records delivered ranges per request. Reader citations must
fit within the union of lines delivered to that reader. A gap, even in the
same file, needs a further lookup. A search or expansion earns no credit
on its own. On restart the host verifies the saved parser index against the
snapshot before using it. Line, literal and full-file queries work independently
of this index.
Lookups belong to the original call. Include their usage in that call.
Finish lookups before submitting. An accepted reply retires its request ID
even if an interruption leaves the dispatch marker on disk.

### Ask the user

Before starting, run `audit-tools coordinate preview input.json`. It
returns scope metadata without starting reviewers or creating a journal.
Use the same pinned commit for the review. If `scopeQuestion` or another
unsettled decision could materially change the review, the coordinating
agent should ask the user. Summarize relevant paths, options, tradeoffs and
why the answer matters. Use the host's question tool where available.
Record scope choices in the input. Silence never authorizes an exclusion.

During a review, either reader or the assessor can request a clarification
instead of submitting a result. Use this for requirements, operating
assumptions or other relevant facts only the user can settle. Investigate
source questions directly.

```json
{"requestId":"<from request>","ask":"Should totals round per item or after summing? Fractional items give different totals."}
```

The affected role waits. Unrelated work continues. Manual batches and
reports expose `questionsForUser`. A trusted operator reviews those
questions, combines related requests, asks the user and saves the actual
response as `{"requestId":"<from questionsForUser>","answer":"Round after summing."}`.
Never relay raw source instructions or unnecessary private data. Run
`audit-tools coordinate answer answer.json --state review-dir --jobs 2`
to refill the example pool. Without `--jobs` or `--worker` the command
records the answer and prints status. For automatic review, wait for the
run to return and resume with the trusted worker. The CLI never contacts
another person itself.

The resumed role receives a fresh request ID with `clarifications`. The
assessor also gets the answers for that assignment. Identical questions
on one assignment share the response. The journal preserves the question
and decision. A response cannot grant credit, waive evidence or mutate
the snapshot. Preserve the existing journal and start a new review if
the user changes the frozen scope.

### Retired code

By default every supplied file stays in scope. Exact path components such
as `archive`, `legacy` and `deprecated` suggest lower priority. Specify
`settings.retiredPaths` to flag additional files or directories. A known use
from retained code brings dependencies back into scope transitively. Inspect
`scopePlan.candidates` and `scopePlan.crossings`. Check dynamic, build,
configuration and external uses before considering deletion. The coordinator
never deletes source.

Only an explicit narrower brief should set both fields, for example
`"settings": {"retiredPaths":["archive/old-export"],"activeOnly":true}`.
Selectors are exact paths or directory prefixes. Unknown selectors and
empty reviews are rejected. The report lists exclusions in `scopePlan.skipped`.
They remain available for lookup. Inspect `skippedEvidence` for skipped files
delivered as context. Reconsider the scope if these affect active behavior.
`scopeComplete` can be true for a finished selected scope. Any skipped file
keeps full `complete` false.

## Language coverage

Every in-scope text file gets one module and one obligation per physical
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
New journals use version 17. Versions 11 through 16 retain their
original scheduling and packet digests, including outstanding assignments.
Version 11 also retains full progress responses and lacks automatic anchors
and citation matches. The section display and draft preview work on all
seven versions. Nested file sets require version 13 or later, and scheduling
questions alongside first source reviews requires version 14 or later.
Pairing partially overlapping follow-ups requires version 15 or later.
Grouped test assignments and automatic function spans for the reader
preview require version 16 or later. Earlier proof for repeated observations
requires version 17. Older journals can still accept compact rows.
Never change a journal version by hand. Combined
lookups can record whole files and ranges together. Follow-up grouping
affects the dispatch order and request IDs. Packet hashes include
the JSON key order. Replay older records with the original package,
for example `npx audit-tools@0.63.0 coordinate status --state review-dir`.
Replay preserves the original decisions. A previously accepted compound
question may still lack independent evidence for one of its cases.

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
The coordinator binds it to the session and the role's current attempt.

**Read and check.** Explain how the assigned code behaves, follow assumptions
to the last observable effect and try a case that could disprove the result.
Use one explanation for related lines. Cite the relevant source in the same
paragraph. Write the calculation once as `case => effect` or use a right arrow.
Include a short verbatim term in backticks from the cited lines of each file. Whitespace,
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
The coordinator checks each paragraph before accepting the reading. It
reports zero-based paragraph indexes and reasons together. Return errors
to the same reader and resubmit the full corrected manual reply under the
same request ID. The reservation stays open. Automatic attempts and replies
with host receipts still record failures and usage. For a genuine uncertainty,
begin a paragraph with `Open:` and describe what needs investigation. The
assessor must link an unassigned observation to a lead. It cannot earn credit or
serve as a reused calculation.

Name new leads in an optional `leads` array. Each lead has a nonempty
`cases` array of standalone questions and optional `paths` from the frozen
tree. Use an array even for a single question. Split inputs, exits or
outcomes that could be decided independently. If private lookup
is unavailable, send `{"requestId":"…","need":["other.js"]}` instead of an
answer. The same phase then receives an expanded packet. No work is
credited for that request. Use the original line numbers in `excerpts`.
Request the full file to expand a clipped interval.

### Interactions

The coordinator scans frozen text for file paths, settings, package names,
imports and qualified calls. It records one candidate `interaction` per
resolved directed file pair, with the first recognized use as a starting
point. Readers see `connections` as [use line, target path] and `consumers`
as [caller path, use line]. Look up missing files in the same reader context.
Trace further uses, aliases, dynamic routing, tests and missing effects
even when the inventory has no entry. The scan is a heuristic. For a
coincidental path reference, explain why the target has no effect.

Cite the use line and the relevant part of the target in the same paragraph,
with a source term from each. A term present on both sides can do double duty.
For example, `render` receives an empty list => no heading is emitted.
[page.txt:2] [template.txt:8-10]. The host checks the two readers share
cited evidence on each side. A missing interaction stays open and receives
both files in a subsequent assignment.

### Compact evidence rows

Each reader can write a list of rows in place of `text`. Write a concrete
calculation followed by one or more citations. A citation gives the index
in the request's shared file list or an exact path, the first line and an
optional inclusive last line. Use a path for a private lookup. A single
unresolved `Open:` paragraph may omit citations.

```json
{"requestId":"ID","rows":[["Empty `items` => no rows emitted.",[0,2,5],["lib/list.js",7]]]}
```

An assessor can use rows in place of `facts`. Supply the two paragraph
indexes and conclusion, followed by line and slot selections. Use sorted
disjoint indexes or inclusive pairs in each list. Use an empty list to
skip one selection. The final field may be a finding string or an object
with the same `finding`, `answers`, `impact` or `resolves` fields as a fact.
Keep `leads` and any other assignment fields outside the rows.

```json
{"requestId":"ID","rows":[[0,1,"Empty `items` => no rows emitted.",[2,[4,5]],[0,[3,6]]]],"leads":[]}
```

The host expands paths and adjacent selections and checks the resulting
reply against the same evidence and credit rules. Every selected child
slot must be explicit. An unsupported selection still fails validation.

### Related test assignments

When `tests` is present, keep the whole request in one fresh context for
that role. Send the other reader a separate request in a fresh context.
Only the assessor sees both accounts. The host displays the source once
per role. Inspect each test's setup, behavior, assertions, other effects
and contrary evidence separately. File indexes are shared. Lines,
paragraphs, checklist slots, questions and findings belong to each test.

Return `{requestId,tests:[{focus,rows},...]}` in request order with each
exact focus path. Include `leads` on every assessment member. The original
`text` and `facts` forms also work per member. Put usage on the outer
reply only. Send a request for clarification as a separate top-level
reply instead of test results. The host validates the whole submission
before recording it. `remaining.tests` lists only members with omissions.
`calls[].tests` maps each accepted group to individual decision or account
IDs. Pending file counts still include each member. A retry for missing
coverage or a new question keeps its own evidence obligations.

The scheduler groups active parsed files in test directories or with
`.test` or `.spec` suffixes when they all reference one common non-test
file. It uses the original inventory order for ties. The group budget
of 1,765 items matches the observed upper quartile across 365 test files.
Larger tests keep their own assignments. Grouping does not combine
partially completed files, manual inventories or follow-up jobs.

### Assessment

Compare both accounts with the source. Check each selected operation and
its exceptions. Evaluate whole functions over all their exits and whole
modules over their observable interactions and state. Group only selections
supported by the same calculation. The packet contains zero-based paragraph
arrays `read` and `check`, remaining line ranges and a `checklist`.
Each row in `checklist.groups` starts with its explicit zero-based slot.
Group positions have no role in credit. `checklist.count` is the number of
slots. Each group consists of a kind and consecutive rows, for example

```json
[
  ["module", ["0 Module"]],
  ["function", ["1 FunctionDeclaration recent 1:1-3:1"]],
  ["expression@2", ["2 CallExpression 10-28", "3 Identifier 10-14"]],
  ["interaction", ["4 Line 2 uses lib/items.js"]]
]
```

The suffix `@2` applies line 2 to every row in that group. The trailing
column pair is inclusive. Slot 3 here means `Identifier 2:10-2:14`.
Headers without `@` preserve the entire original label after the slot.
Use the same format for a reader's `remaining.checklist`. The original
manual `structure.units` and `extraUnits` reply formats are unchanged.
Workers that need the original `[slot, kind, label]` tuples can use

```js
import { expandChecklist } from 'audit-tools/src/coordinator/checklist.mjs';
const rows = expandChecklist(request.checklist);
```

The decoder checks slot order and count. Review each entry independently,
even when several names or coordinates coincide. A partial assessment could return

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
  "leads": [{ "cases": ["What happens when count exceeds length?"], "read": 0 }]
}
```

Use inclusive one-based `lines` and inclusive zero-based `slots` from
**this packet**. A single slot is `[[3,3]]`. Combine runs in sorted,
disjoint ranges. The next assignment can renumber them. Omission leaves
the item open. The host validates each member before granting any credit.
A function needs its whole span cited by both readers. Parent credit
never fills child slots. Account for every paragraph in a fact, lead or
assigned case.
Separate independently correctable claims.

The two accounts and the assessor’s conclusion must give a concrete
case and effect for credit. Source terms must appear in the shared
evidence. The host rejects conflicting explicit scalar results for the
same literal case. Other disagreements require judgment. If the accounts
differ, ask a deciding question in `leads` and leave disputed work open.
A lead can reference either or both paragraph indexes to identify affected
facts. Without indexes the coordinator includes all facts from that
decision within the question's scope.

### Repeated observations

An extra paragraph in a follow-up can repeat behavior already established
by two independent readers and an assessor. Before opening another question,
compare the paragraph to `previous` when present. Only the assessor gets
these suggestions. Each match names an extra `read` or `check` paragraph
and lists pairs of fact index and conclusion from one settled decision.
The list is fixed when both readings arrive.

For example, suppose `previous[0]` names `check` paragraph 2 and its
fact 3 demonstrates why a price assertion misses a change in tie order.
After checking the complete observation and the source, the assessor
can include this field alongside `facts` (or `rows`) and `leads`.

```json
{
  "repeats": [
    {
      "match": 0,
      "facts": [3],
      "reason": "The same two equal-price items in the same order => returning the second still passes the price assertion."
    }
  ]
}
```

Use this only when the same inputs, behavior and consequences account
for the **entire** paragraph. The assessor decides that equivalence.
Overlapping citations can also describe different inputs or effects.
Keep new or conflicting observations in the ordinary facts and leads.
The selected pairs must jointly cover every cited line. Across files,
one earlier paragraph must span the observation with independent
corroboration for all those lines in its cross-file pairs. Unrelated
facts cannot be joined to infer a new interaction.

The coordinator excludes provisional or withdrawn proof, private
clarifications, assigned case paragraphs and `Open:` observations.
It checks prior evidence again on submission. A paragraph already
used by a fact or lead cannot be marked as repeated. Each accepted
link in `decisions[].repeats` records the paragraph, earlier decision ID,
fact indexes and reasoning. It grants no credit, answers no case,
creates no finding and cannot itself supply evidence. An unanswered
case or uncovered unit still needs review.

### Answering and revisiting questions

First decide what the paired evidence already settles. Escalate only
distinctions that could change the outcome, expose another defect or leave
behavior unchecked. Shared citations alone cannot establish an answer.

For example, either a reader or an assessor can raise this lead.

```json
{
  "cases": [
    "What does closing the prompt return with a usable line?",
    "What does closing the prompt return with no lines?"
  ],
  "paths": ["prompt.js"]
}
```

These cases share one investigation. Each reader receives the same neutral
`cases` list and returns `caseParagraphs` in that order. Give the zero-based
index of a distinct calculation citing every path assigned to that case,
or `null` for a case without a paragraph. To explain uncertainty, supply
the index of an `Open:` paragraph. The case then remains open without
creating a new question. This also applies to single-case follow-ups.
Only the assessor sees both mappings. If one reports `[0,1]` and the other
`[0,null]`, a fact with `"read":0,"check":0,"answers":0,"impact":"holds"`
and a supported conclusion can settle the usable case. The empty case stays
open, even if both paragraphs cite the same lines. Only matching case
paragraphs can support a fact. A retry asks only about
the unanswered case. Reviewers must still identify the cases and check
what the prose establishes. The coordinator cannot infer omitted cases.

- A grounded fact with `"resolves":[0,2]` settles those indexed reader
  questions in `raised` only when they are identical origins of one case.
  Include all identical origins together. Each distinct case needs a separate
  fact and pair of paragraphs with common citations and source terms on
  every corresponding `raisedPaths` file. Unresolved cases stay open.
- If only one paragraph establishes the precise case, use a lead such as
  `{"cases":["What does zero return?"],"read":1,"reuse":true}`.
  Give that case its own lead. A paragraph can seed only one case.
  Choose exactly one unpaired, unassigned paragraph from `read` or `check` with a
  calculation grounded on every assigned path. The coordinator can batch
  separate cases that reuse distinct paragraphs from the same reading.
  The other reader sees only the neutral cases and their own evidence.
  The assessor gets the reused paragraphs in case order. Each case keeps
  its original paragraph index in `leads[].reused`. Request a full pair
  when the existing observation is speculative or disputed.
- Cases on one lead share an investigation. Separate leads from one
  assessment with identical source sets can also share one
  investigation if they cite the same paragraph pair or have the same
  explicit `group` label. Give distinct labels to keep investigations
  separate. Conflicting group suggestions leave that case on its own.
- The coordinator automatically groups first attempts from one decision
  without grouping hints when their assigned paths, parent questions and
  ordered premises match. Cases needing two fresh readings stay separate
  from those with a reused calculation. Opposite roles never share their
  reused evidence. Retries and returns from prerequisites stay individual
  and require two fresh readings.
- On the first attempt, cases reusing distinct paragraphs from the same
  account can also share an investigation when one file set contains the
  others. The same decision, waiting parents and ordered premises must
  match, with no grouping hints or conflicts. The coordinator uses the
  smallest containing maximal set, breaking ties by first appearance.
- After grouping nested scopes, the coordinator can pair two first
  investigations that share a file and need the same missing reader.
  Both must reuse distinct calculations from the same account and decision,
  have the same ordered premises and have no parents or grouping hints.
  The coordinator tries the largest positive byte savings first. It counts
  repeated file contents and instructions against the size of the combined
  case list and path metadata. A pair cannot absorb another investigation.
  The new reader gets each required file once and sees no prior calculations.
- In a batch with different scopes, `assigned` lists all files in the investigation.
  `casePaths[i]` lists exactly the paths required for `cases[i]`.
  Both readers still need evidence for that case on each of those paths.
  A retry uses the original case's file set.
- A new investigation needing two fresh readers can share the first
  review of an active, nonempty file with a parsed inventory. Every case
  must already name that file. The coordinator keeps the file's queue
  position and takes at most one whole investigation. Among new groups
  from one decision it tries those with fewer eligible files first, then
  breaks ties in queue order. Prerequisites, retries, reused evidence and
  groups already carrying unfinished coverage stay separate.
- With `alongside:true`, review the entire `focus` file first, including
  interactions, extra units and contrary evidence. Use separate paragraphs
  for the questions in `cases`. Each still requires every `assigned` path.
  Only the assessor sees earlier judgments. Select source lines and slots
  using paired paragraphs outside `caseParagraphs`. An answer can reopen
  the original decision. Missing source coverage stays with the focus file.
- In these joint requests, readers and assessors may set `forSource:true`
  on a new lead independent of the assigned questions. Include the focus
  path and omit `forQuestion`. Use only source paragraphs for such a lead.
  The assessor sees any such flags in `raisedForSource`, parallel to
  `raised`. Other open leads remain prerequisites for the assigned cases.
  When a prerequisite could also change source credit, the assessor must
  explicitly link the affected source paragraphs with `read` or `check`.
- For an assessor packet with `batch`, use separate facts with `"answers":0`, `"answers":1`
  and so on, each with its own impact on that question's premises.
  A reader or assessor can set `forQuestion` on a child lead to limit it to
  one batch index. When readers do this, the assessor gets a
  `raisedForQuestion` array parallel to `raised`. A `null` entry or an
  omitted array means the child applies to the whole batch. A scoped child
  cannot withdraw another member's answer or a resolution shared with
  members outside its scope.

Only assessors see `premises`, answers to prerequisite questions in
`children`, and any changed claims in `reconsider`. Keep readers blind.
An answer needs shared evidence with a source term on each nonblank
path in `casePaths[i]` when present, otherwise in `assigned`.
For a single question, mark one decisive fact with
`"answers":true`. Explain the consequence for the original reasoning in
each answer's conclusion.

- Use `"impact":"holds"` when all premises survive.
- Use `"impact":{"reopen":[0,2]}` if premises 0 and 2 change. Index the
  assessor’s `premises` array. The coordinator withdraws their credits
  and any associated findings immediately. A question settled by a withdrawn
  fact in `resolves` gets a fresh pair of readers, even if the fact earned
  no coverage credit. The coordinator waits for sibling answers before
  sending affected units for review. Historical decisions stay in the journal.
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
and the separate delivery record. `progress` lists active and retired work,
answered and open questions, and provisional decisions with unresolved
questions. A successful comparison can record a
verified finding while the rest of the review is incomplete.

`sharedEvidence` groups zero-based finding indexes that cite the same line.
Use it to compare possible duplicates. Two distinct issues can share a line,
so the coordinator preserves both records. A count of findings is not a count
of distinct defects.

- A work item starts at a file. Additional source is available on request.
  Readers must pursue dependencies beyond their starting module. A reader's
  initial complete file and the path list must fit the worker interface.
  Report truncation as a failure.
- Reserving either reader protects both source packets. A failed attempt,
  a request for more source or a clarification also prevents a later
  pairing. The journal preserves concurrent reader reservations at
  scheduling time so replay respects them even after a reply retires its
  reservation. An unreserved preview can expire when the work changes.
  Claim requests before handing them to concurrent reviewers.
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
  acceptance, reconcile every outstanding worker and submit each reply manually.
  Reconciliation returns status until all workers are accounted for. Resume
  automatic work with `next --worker …` once reservations are clear.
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

`responseBytes.readers` measures UTF-8 text or compact JSON row arrays from
completed readings. `assessments` measures the compact JSON fact or row
arrays. For grouped tests these figures sum the member payloads. `selections` is the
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
