# Audit Tools contract tests

`npm test` builds the package and runs the contract tests. CI and the package
release use the same suite. `npm run test:built` reuses an existing build.

- [Audit handoff](purpose-handoff-entry.test.mjs): exercises the real CLI across
  fresh invocations, from planning and independent discovery through pause,
  resume, evidence reconciliation, and consistent JSON and Markdown reporting.
- [Remediation final gate](self-remediation-gate.test.mjs): runs the built
  remediation gate against local fixtures and checks that failed required
  verification prevents closeout.
- [Offline review replay](review-replay.test.mjs) compares pending questions by
  operation and checks inspection overlap and unresolved traces.
- [Host review experiment](review-experiment.test.mjs) exercises both packet
  layouts, independent acceptance, retry isolation and usage accounting.

This is a deliberately small smoke suite, not comprehensive regression coverage.
Removed tests remain in Git history. Static checks and release gates are separate.

## Offline review replay

After `npm run build`, run either command from the checkout. Both write JSON to
stdout, leave the audit untouched and require no model calls.

```sh
node scripts/review-replay.mjs --purpose path/to/audit-purpose-archive.json
node scripts/review-replay.mjs path/to/review_plan.json path/to/repo_manifest.json
```

For purpose reviews use the completion step's `purpose_archive` path. The summary
counts extra normalized bytes claimed across owners, including deliberate independent
reviews. It cannot see repeat reads by one owner. Check `unchecked` and `open_questions`
together because reviewers can disagree about an otherwise checked flow.

For question plans, use the same frozen manifest as the planner. The comparison
charges each referenced file once per group. Only a pending behavior and test
pair for one operation with matching dependencies can share a group. Prior signals
and evidence-dependent questions stay separate. Skips and omissions earn no credit.
This estimates source demand only. Neither output measures tokens or defect recall.

## Host review experiment

Use one small, self-contained operation per fixture. Keep the expected answer
and revision labels outside the fixture. For example, save this as *fixture.json*.

```json
{
  "operation": "Return a stored number",
  "contract": "getValue must preserve the supplied number.",
  "entry": "entry.js",
  "sources": {
    "entry.js": "export function getValue(n) { return n; }",
    "entry.test.js": "assert.equal(getValue(17), 17);"
  }
}
```

After a build, run `node scripts/review-experiment.mjs fixture.json`. The tool
plans the operation in memory, checks for an eligible behavior and test pair
and emits two separate baseline packets and a shared packet. Other planner
questions appear under `outside_pair`. This measures review of an assigned
operation only. No live submissions, source lookup or model calls occur.

Send only the `prompt` of each pending packet to a fresh reviewer session.
Use the same model, instructions and settings across both arms. Keep external
tools off and separate the inputs from any hidden oracle. The host appends
one object per attempted packet to an ordered JSON array in *attempts.json*.

```json
[
  {
    "packet_id": "<issued packet ID>",
    "answers": [{
      "assignment_id": "<issued assignment ID>",
      "parts": [{
        "part_id": "<requested part ID>",
        "outcome": "clean",
        "reason": "The function returns its argument directly.",
        "source_refs": [{"path": "entry.js", "start_line": 1}]
      }]
    }]
  }
]
```

Supply `usage` on each attempt with nonnegative integer `input_tokens` and
`output_tokens` from the host, including cached input and reasoning exactly
once. Include all calls for that attempt. Omit usage when unavailable, which
makes the arm total null. Record a failed call with empty `answers`. Keep
failed attempts in the log. Never send one arm's answers to the other.

Run `node scripts/review-experiment.mjs fixture.json attempts.json` after
each batch. A partial response retains valid siblings and issues new IDs
only for unanswered or rejected assignments. Keep the fixture and tool version
fixed. Wrong packet IDs fail the replay. Inspect `errors` for answer issues.
The tool checks bindings, part completeness and source coordinates. It cannot
tell whether the cited code actually supports the answer.

Compare usage only after both pending lists are empty. Count inconclusive
answers separately. Independently match findings to the hidden defects and
inspect clean controls for false positives. A finding remains a lead until
adjudicated. Record actual spend separately because input and output may be
priced differently.
