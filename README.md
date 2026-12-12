# Operation Auditor

Which commands did the review plan miss? This is the first working slice of a new
whole-codebase auditor. It reads a frozen Git tree, finds static command registries,
traces their handlers and produces one review question per resolved command. An
optional inventory makes omissions measurable even when an entire file was read.

## Try it

Use Git and Node.js 22.14 or newer. From the project root, run

```sh
npm ci
npm run verify
node src/cli.mjs . --entry examples/commands.ts --expect examples/expected.json --evidence
```

The two example commands share a handler. The JSON contains two questions, two
matched registrations, and a single copy of the handler's source. The example is
tracked here so a fresh checkout can reproduce it.

To examine a different repository, run `node src/cli.mjs /path/to/repo`. By default
it reads all supported files at HEAD. Uncommitted changes are excluded.
The target's code is never run. Use `--help` for the complete command line.

| Option | Effect |
| --- | --- |
| `--ref revision` | Resolve a commit, branch or tag once before reading files. |
| `--entry path` | Look for registrations in one repository-relative file. Imports can still resolve elsewhere in the same commit. |
| `--expect file` | Compare the plan with an independent JSON array of `entry`, `name` and `handler` strings. Paths are relative to the Git root. |
| `--evidence` | Include cited source lines. Overlapping ranges in the same file appear once. |

## Read the results

Each operation has a command name, a registration and a handler with inclusive
one-based line numbers. The question asks what outcome the contract requires.
The inventory reports files read, declared commands, assigned questions and the
UTF-8 size of the deduplicated excerpts using LF separators. No model is called.

Comparison happens **after** discovery. Missing commands and wrong handler paths
are reported separately. Additional commands are informational because the key
may cover only part of the repository. Exit 0 means no reported gaps in this
check, 1 means gaps or mismatches, and 2 means input or execution failed.

## Boundaries

The detector looks for top-level literal tuple lists or object maps named
`commands`, `routes`, `verbs`, `commandTable` or `commandRoutes`, including common
case and underscore variants. It supports inline functions, local declarations
and named relative imports. JavaScript imports prefer an exact committed file.
Other imports use TypeScript resolution against the snapshot. Direct assignments
to a handler name make its initializer unreliable, so the tool reports a gap even
if the write might refer to a shadowed variable. Computed registrations, duplicate
names within a file and unresolved handlers can also leave gaps.

The tool does not infer every entry point or validate the behavior of a handler.
Other conventions, runtime registration and other languages may be absent from
the plan. Submodule contents and source symlinks are excluded. Source is held
in memory. Use an independent list of expected commands to catch silent omissions.
