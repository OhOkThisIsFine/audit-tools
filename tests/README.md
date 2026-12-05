# Audit Tools contract tests

`npm test` builds the package and runs both contract tests. CI and the package
release use the same suite. `npm run test:built` reuses an existing build.

- [Audit handoff](purpose-handoff-entry.test.mjs): exercises the real CLI across
  fresh invocations, from planning and independent discovery through pause,
  resume, evidence reconciliation, and consistent JSON and Markdown reporting.
- [Remediation final gate](self-remediation-gate.test.mjs): runs the built
  remediation gate against local fixtures and checks that failed required
  verification prevents closeout.

This is a deliberately small smoke suite, not comprehensive regression coverage.
Removed tests remain in Git history. Static checks and release gates are separate.
