# Comparing audit methods

Choose a question before running a trial. For example, does starting from command
handlers miss defects that a file-by-file review catches? Keep the public task,
repository, model, tools and resource policy the same. Give each method a fresh
session and let it decide what to read. Only the evaluator sees the answer key.

## Prepare the cases

Start from [benchmark.json](../examples/benchmark.json). Each case has a unique
`id`, a `split` of `development` or `held-out` and the public `task`. Use either
inline `files` with `path` and `text`, or a Git repository and revision.

```json
{
  "id": "case-7",
  "split": "development",
  "task": "Check that summary totals include every ticket category.",
  "repository": "../tickets",
  "ref": "HEAD"
}
```

Relative repository and adapter paths start at the suite directory. Use a commit
hash for repeatable comparisons. Git cases include tracked regular UTF-8 text
at that commit, across languages. Uncommitted changes stay out. Binary content,
symlinks, submodules and unreadable paths appear in `excluded`. Everything fits
in memory or the run must be split into smaller suites. Review the text first.
A fix description, stored grade or audit report committed to the target can
disclose answers. The harness does not redact the repository.

Include buggy and fixed snapshots, controls and examples outside any one
method's preferred discovery mechanism. Assign related revisions to the same
split. Identical snapshots cannot cross splits. Keep real held-out cases private
until the methods are fixed. The public examples exercise both split labels for
testing and are unsuitable for measuring generalization.

```sh
node src/cli.mjs bench key examples/benchmark.json --out template.json
```

This produces a blank key without running adapters. Before collecting results,
fill each case's `targets` with independently established defects, each with a
unique `id` within that case and a `description`. Use an empty list for a known
control. Each digest binds the task and all sorted paths and contents. See
[the demonstration key](../examples/benchmark-key.json).

## Add a participant

Specify at least two methods with distinct IDs, a version string and either
`"builtin":"file-first"`, `"builtin":"operation-first"` or a Node adapter.

```json
{ "id": "review-by-package", "version": "1", "adapter": "./packages.mjs" }
```

The two built-ins demonstrate a single rule for direct sums over a typed numeric
record. One walks top-level functions in JS/TS files. The other uses
[Operation Auditor](operation-auditor.md) to restrict the same check to discovered
handlers. Unsupported expressions can produce unresolved cases. New external
methods can use any language, evidence collection method or model behind their
Node entry point.

The [review coordinator](coordinator.md#benchmark-participant) is an external
participant for mixed-language text trees. Its private evidence journal stays
outside the grading packet. Use workers that implement the
[structure review protocol](coordinator.md#language-coverage) for unfamiliar
formats and partial parses.

Treat suites and adapters as trusted programs. Every attempt starts a new Node
process in a fresh temporary directory. The process inherits host permissions
and the environment. This isolates ordinary sessions but provides no sandbox.
Use a separate restricted host for untrusted software. The harness supplies a
single JSON object on stdin with only `task`, `files` and the common public
`settings`. It does not check out or run the target.

Set `settings.model`, `settings.tools` and `settings.policy` to nonempty strings.
Declare cache policy and other controlled conditions there as needed. Adapters
must honor them, avoid reusing sessions and keep method identifiers out of
claims. The runner records the declared version and entry file hash. Pin adapter
dependencies and model versions separately. A harness cannot verify provider
settings or reconstruct a missing bill from source length.

Print one JSON response on stdout. This example shows a response from a
hypothetical metered reviewer.

```json
{
  "findings": [{
    "claim": "Paused jobs disappear from the total.",
    "evidence": [{"path": "summary.ts", "line": 2}]
  }],
  "unresolved": [],
  "usage": {
    "inputTokens": 300, "cachedInputTokens": 50, "outputTokens": 40,
    "toolCalls": 2, "retries": 0, "costUSD": 0.004
  }
}
```

Each finding needs a concrete claim and at least one repository-relative path
and one-based source line. Use `findings: []` when there are no findings and
explain abstentions in `unresolved`. Include every call and retry in provider
totals. Cached input is part of input. Count tool responses already billed in
input only once. Omit unavailable counters. Return `{"error":"reason","usage":{}}`
with the available usage on a failed attempt. A nonzero exit always counts as
failure, even if a valid response reports usage. Crashes and invalid output also
produce failures. Elapsed time includes adapter startup.

## Run, judge and score

Set `repeats` to the number of paired repetitions chosen for the study. The first
method rotates across cases and repeats. The harness freezes every case before
the first attempt. It never supplies one method's results to another.

```sh
node src/cli.mjs bench run examples/benchmark.json --out run.json
node src/cli.mjs bench blind run.json --out claims.json
node src/cli.mjs bench score run.json --key examples/benchmark-key.json --decisions examples/benchmark-decisions.json --out report.json
```

Use fresh output paths. The CLI reserves the destination before running methods.
Run files include all source text and private provenance.
The blind packet also contains the source. Keep both private. Give the judge
only the blind packet and the relevant criteria indexed by digest. Blind packets
collapse identical claims and citations, remove method, cost and case labels,
and order results by content. The text of a claim may still suggest its author.

Have an independent judge check behavior against evidence. Record one decision
per finding ID as in [the saved judgments](../examples/benchmark-decisions.json).

| Decision besides `id` | Meaning |
| --- | --- |
| `"target":"paused-jobs"` | Confirmed known defect in this case |
| `"additional":"new-id"` | Independently confirmed extra defect |
| `"verdict":"false-positive"` | Incorrect claim |
| `"verdict":"pending"` | Insufficient evidence or disputed |

Assign the same target or additional ID to different descriptions of the same
defect. Each counts once per attempt. Unjudged claims stay pending. No method
can award itself credit by printing a target name. Rescore a saved run without
the repository, model or adapters. Its checksum catches accidental edits.
Protect the original artifact and keys separately.

## Interpret the report

- `pairs` compares the methods on each case and repeat, including targets that
  everybody missed. A failed, empty or unresolved attempt still faces every
  known target. An unresolved control provides no assurance of correctness.
- `summary` keeps splits separate and shows variation in `byRepeat`. Counts
  aggregate detection opportunities over repetitions. Known recall is found
  divided by found plus missed. Judged precision uses confirmed known and extra
  defects versus confirmed defects plus judged false positives. Unjudged claims
  make scores provisional. `controlFalsePositives` counts false claims on cases
  with no known targets.
- `usage` sums each metric only when all attempts reported it. `measured` counts
  contributing attempts. Tokens equal input plus output. Cost per confirmed
  detection uses the same deduplicated hits as precision. Missing measurements
  and undefined ratios are `null`. Zero-hit runs retain their full recorded cost.
- Exit 1 preserves results with failed attempts or, when scoring, pending
  judgments. Invalid arguments, keys or artifacts exit 2. A completed comparison
  can show poor recall and still exit 0. Compare paired disagreements, unresolved
  work and actual spending before choosing a method.
