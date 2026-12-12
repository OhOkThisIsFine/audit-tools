# Operation Auditor

This repository is a new whole-codebase auditor. Start with [the working example and scope](README.md).
Our goal is to find missed behavior and reduce repeated source reads. For every operation,
show what we know, cite the source, and say which questions remain unanswered.

## Current slice

- `src/snapshot.mjs` reads a Git commit without executing the target.
- `src/commands.mjs` detects static JavaScript and TypeScript command registries
  and records direct literal returns or a reason the result is unknown.
- `src/plan.mjs` produces review questions, deduplicates source lines, and compares
  results with an optional independent inventory. `src/cli.mjs` exposes the command line.

A planned question is still unreviewed. A handler match establishes only which
implementation was found. Compare optional `returns` expectations separately,
after discovery. Keep unknowns distinct from mismatches. Do not count source
bytes as model tokens.

## Next

The shared formatter in the example still has an input-dependent return.
When extending outcome checks, start with a failing example and hold the
independent expectation fixed across revisions, as in `tests/snapshot.test.mjs`.

Work from these goals and the code in this tree. Earlier releases are reference
material in Git history. Carry a piece forward only for a demonstrated need in a
current feature. There is no compatibility target for previous releases.

Run `npm ci` in a fresh checkout and `npm run verify` before committing.
Use a pull request and wait for the required `checks` job before landing.
