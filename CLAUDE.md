# Operation Auditor

This repository is a new whole-codebase auditor. Start with [the working example and scope](README.md).
Our goal is to find missed behavior and reduce repeated source reads. For every operation,
show what we know, cite the source, and say which questions remain unanswered.

## Current slice

- `src/snapshot.mjs` reads a Git commit without executing the target.
- `src/commands.mjs` detects static JavaScript and TypeScript command registries.
- `src/plan.mjs` produces review questions, deduplicates source lines, and compares
  results with an optional independent inventory. `src/cli.mjs` exposes the command line.

A planned question is still unreviewed. A handler match establishes only which
implementation was found. Keep expected answers out of discovery and report
unknowns separately. Do not count source bytes as model tokens.

## Next

Connect each discovered operation to an independently stated expected outcome.
Start with a failing example where the right handler returns the wrong result.
Keep the evidence that distinguishes the failing revision from the fixed one.

Work from these goals and the code in this tree. Earlier releases are reference
material in Git history. Carry a piece forward only for a demonstrated need in a
current feature. There is no compatibility target for previous releases.

Run `npm ci` in a fresh checkout and `npm run verify` before committing.
Use a pull request and wait for the required `checks` job before landing.
