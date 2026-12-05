# Minor open bugs (low severity)

> The LOW-severity tail of [`open-bugs.md`](open-bugs.md), split out 2026-08-28 when that file
> reached its 120,000-byte ceiling and every new entry had to be paid for by condensing another.
>
> Same rules, same lifecycle, same sweeps — this is a size split, not a lower standard. An entry
> here is still a fixable defect that is fixed in tooling and DELETED once it ships. Severity is
> the only thing that decides which file an entry lives in, so re-tagging one moves it.
>
> Part of the split backlog — index: [`docs/backlog.md`](../backlog.md).
> A living to-do list, not a status log. Remove an entry once it ships; record durable
> contracts and rationale in project memory or `CLAUDE.md`, never "where the code is today".

- **File-lock checks are cooperative, not an atomic write fence (2026-10-06, low).** Heartbeat loss now latches, and the shared locked JSON stores and remediation lifecycle writer recheck ownership before writing. Other state-changing lock users may still lack a check, and a check plus rename is not one atomic operation. P3 of the canonical implementation plan is a separate protocol decision. **Property:** evaluate a remaining caller only when an actual stale-write path warrants work; do not treat the heartbeat or a pre-write check as an atomic guarantee.

- **DD-9 + charter slice-staleness — residual only, revisit on live evidence (2026-07-23, low,
  accepted).** The pair SHIPPED; its mechanism record is the single home —
  [`intent-gate-charter-slice-design-2026-07-23.md`](../reviews/intent-gate-charter-slice-design-2026-07-23.md).
  The charter now hashes the docs and consensus-member comments that its packet reader actually reads, plus
  the full path inventory. Nonmember source prose is intentionally outside that read set.
  Remaining cost question: a revert pair can re-run the equivalence judge because verdicts are
  materialized into the baseline. Keep the conservative behavior unless live cost justifies another change.

- **Graph path index drops source files whose extension is not lower case (2026-12-05, low).** `/\.pyi?$/` in `src/audit/extractors/graphPathIndex.ts` and the `RUNTIME_SOURCE_EXTENSION_ALIASES` lookup in `graphPathUtils.ts` match case-sensitively, while `isPythonSourcePath` matches `.PY`. An import of `pkg/Util.PY` loses its graph edge. The fix changes extraction output, so it needs an extractor cache-key bump. **Property:** a file that a source predicate accepts is indexed under the same extension rule.

- **A sealed purpose result that fails validation has no stated recovery (2026-12-05, low).** `readSealed` in `src/audit/cli/purposeAuditStep.ts` reads `purpose-review/sealed/<lane>.json` before the inbox, so after a validator change the run cannot advance, and the error names no action. An IO error while sealing an inbox result also reads as "repair the result". **Owner decision (2026-12-05):** add a tool-owned reopen verb (for example `audit-code reopen-lane --lane <id>`) that moves the sealed copy aside and records the reopen in the run ledger; the error names that command. Never a hand delete. **Property:** every refusal names an action that unblocks the run.

- **`runTrackedAsync` can report a Windows owned-job helper exit as a normal exit (2026-12-05, low).** If the helper exits before it reports the root exit, the result carries an exit status and no error, so callers such as `resolveRunSince` treat an unfinished run as an answer from git. **Property:** a result without an observed root exit carries an error.
