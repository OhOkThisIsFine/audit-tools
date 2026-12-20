# Audit method benchmark

Which audit method finds defects that another misses, and what does each detection
cost? Run different reviewers against identical source snapshots, judge their
findings without method labels and compare the results case by case.

## Try the offline comparison

Use Node.js 22.14 or newer and Git. Run the demo without a checkout
with `npx audit-tools@0.69.0 bench demo`. For a global install, run

```sh
npm install --global audit-tools
audit-tools bench demo
audit-tools coordinate --help
```

From a source checkout, run

```sh
npm ci
node src/cli.mjs bench demo
```

The demo runs two methods twice on four small repositories represented as text.
Both methods check whether a total includes every category. One scans files.
The other follows command registrations to their handlers.

| Case | File-first | Operation-first |
| --- | --- | --- |
| Report omits pending tickets | Found | Found |
| Corrected report | No finding | No finding |
| Utility omits paused jobs | Found | Missed, no registry |
| Corrected utility | No finding | No registry, unresolved |

Read `pairs` for the evidence of agreement and disagreement and `summary` for
the metrics by method, dataset split and repeat. The example uses no model.
Its public labels and tiny fixtures demonstrate the mechanics. They cannot
establish a general winner or measure model savings.

## Compare your own methods

[The benchmark guide](docs/benchmark.md) covers Git snapshots, independent
adapters, blinded decisions, failure accounting and the JSON formats. Start with
[the example suite](examples/benchmark.json). Replace either built-in with a
trusted Node adapter that accepts a task, files and shared settings. Each method
chooses where to look. No list of operations is supplied.

```sh
node src/cli.mjs bench run examples/benchmark.json --out run.json
node src/cli.mjs bench blind run.json --out claims.json
node src/cli.mjs bench score run.json --key examples/benchmark-key.json --decisions examples/benchmark-decisions.json
```

Run files include the full target text. Keep them private and outside the
target repository. Only give the independent judge the blind packet and the
grading criteria. Keep expected answers out of the target snapshot.

## Coordinate a functional review

Give two readers the same frozen source independently. A third reviewer checks
their explanations against the code. The [review coordinator](docs/coordinator.md)
tracks lines, expressions, functions, modules and candidate interactions
between files. It accepts mixed-language text and asks both readers to
inventory unknown structures independently. Readers give short calculations.
The coordinator checks their source references, assigns uncovered work and
reopens judgments when later answers change their premises. It leaves the
source unchanged. Each reader can inspect candidate definitions in one
private lookup. Once both accounts are sealed, the assessor sees possible
citation matches and checks each calculation against the source.
Try the scripted offline example with a new directory for
the private records.

```sh
node src/cli.mjs coordinate start examples/coordinator.json --state .audit-tools-review --worker examples/coordinator-worker.mjs
```

For in-session review, keep [one coordinator](docs/coordinator.md#persistent-manual-review)
open with `coordinate serve input.json --state DIR --jobs N`. Set `N` to the
host's reviewer capacity. The host receives new assignments and compact
progress together. Each request already contains the
[compact evidence view](docs/coordinator.md#compact-evidence-for-one-reviewer).
Give each request to a fresh reviewer with private access to frozen source.
For numbered source and explicit checklist slots, use
[`session.reviewer(requestId)`](docs/coordinator.md#private-reviewer-tools)
in the host or `audit-tools coordinate read packet.json` for one saved packet.
Revisit just the two sealed accounts with `--section accounts`. The draft
check shows omitted lines and slots before the assessor submits. It points
to draft facts with matching evidence so the assessor can check the
explanation before changing any selection.
Reviewers can [look up functions, call sites and lines together](docs/coordinator.md#private-source-lookup)
and expand to full files whenever context matters. Search the frozen path
catalog with `coordinate source --state DIR --request ID --paths TEXT`.
In grouped results, prepend the directory prefix to each filename.
Use `--query queries.json` to search filenames and retrieve known evidence
in one request. Only delivered source can support citations.
The checklist groups related labels and keeps every slot explicit. Assessors can expand
any file indexed in their own packet. Submit results
as they finish. The coordinator flags formatting errors before accepting a
reading. The coordinator [groups compatible follow-ups](docs/coordinator.md#answering-and-revisiting-questions)
from one decision. Two investigations with overlapping files can share the
missing reader when their existing calculations came from the same account.
When a question needs two fresh readers and names a
file still awaiting its first review, they can investigate it alongside
that review. The file needs its own evidence for coverage. Each case
keeps its own pair of calculations and decision.
Automatic Node workers also run concurrently.
See [parallel review and scope](docs/coordinator.md#parallel-review-and-scope)
for recovery and explicitly narrowing a review to active files. Full coverage
is the default. The example handles only its fixture. No provider is configured.

## Inspect one repository

[Operation Auditor](docs/operation-auditor.md) is also available as a standalone
JS/TS command checker. Its static discovery powers the operation-first example.
To check the shipped command inventory, run

```sh
node src/cli.mjs . --entry examples/commands.ts --expect examples/expected.json --evidence
```

Use `npx audit-tools@0.69.0 .` in a target checkout or
`audit-tools /path/to/repo` after a global install. The `audit-code`
command is an alias for `audit-tools`.

Run `npm run verify` for type checking and the test suite.
