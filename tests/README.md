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
