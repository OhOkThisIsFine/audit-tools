# Operation Auditor

Which commands did the review plan miss? Can the right handler return the wrong
value? The auditor reads a frozen Git tree, finds static command registries,
traces handlers and produces one review question per resolved command. An
independent inventory can expose missing commands, wrong handlers and incorrect
literal returns.

## Try it

Use Git and Node.js 22.14 or newer. From the project root, run

```sh
npm ci
npm run verify
node src/cli.mjs . --entry examples/commands.ts --expect examples/expected.json --evidence
```

The JSON contains three questions and three matched registrations. The `show`
and `preview` commands share one copy of the formatter's source. Only `status`
has a return expectation. Look for `"ready"` and the line that supplies it in
`comparison.outcomes.matched`.

To examine a different repository, run `node src/cli.mjs /path/to/repo`. By default
it reads all supported files at HEAD. Uncommitted changes are excluded.
The target's code is never run. Use `--help` for the complete command line.

| Option | Effect |
| --- | --- |
| `--ref revision` | Resolve a commit, branch or tag once before reading files. |
| `--entry path` | Look for registrations in one repository-relative file. Imports can still resolve elsewhere in the same commit. |
| `--expect file` | Read an independent JSON array after discovery. Each row needs `entry`, `name` and `handler` strings, with an optional `returns` value. Paths in the rows are relative to the Git root. |
| `--evidence` | Include cited source lines. Overlapping ranges in the same file appear once. |

## Read the results

Each operation has a command name, a registration and a handler with inclusive
one-based line numbers. The question asks what outcome the contract requires.
The inventory reports files read, declared commands, assigned questions and the
UTF-8 size of the deduplicated excerpts using LF separators. No model is called.

`comparison.matched` counts commands found under the expected entry and name
with the expected handler path. Additional commands are informational because
the key may cover only part of the repository. Every question still needs review.

### Check a return value

For example, the last row of [the inventory](examples/expected.json) requires
the `status` command to return `"ready"`.

```json
{ "entry": "examples/commands.ts", "name": "status", "handler": "examples/commands.ts", "returns": "ready" }
```

Each operation's `returnEvidence` gives a value and its source lines or a reason
the value is unknown. Only rows with `returns` enter `comparison.outcomes`.
Omit the field for a wiring check alone. Use `null` to require a literal `null`.
Strings, booleans and finite JavaScript numbers are also supported. Integers must
be in the JavaScript safe integer range because JSON parsing can round larger
values. Fractions use JavaScript floating-point precision. Values are compared
without type conversion.

| Outcome | Meaning |
| --- | --- |
| `matched` | The expected handler directly returns the expected literal. |
| `mismatched` | It returns a different literal. The report includes both values and the source location. |
| `unknown` | The command is missing, the handler path differs, or the return cannot be established. Each row explains why. |

The [CLI regression test](tests/snapshot.test.mjs) holds the inventory fixed
across commits. Changing just `return 'busy'` to `return 'ready'` moves the
outcome from `mismatched` to `matched`. Both reports identify the same handler.
To compare your own revisions, run the command twice with different `--ref`
values and the same `--expect` file. Keep the commit and cited lines together.

Exit 0 means no gaps in the requested checks. Exit 1 means a discovery gap,
a missing or incorrect handler, or a mismatched or unknown requested return.
Exit 2 means invalid input or an execution failure.

## Boundaries

The detector looks for top-level literal tuple lists or object maps named
`commands`, `routes`, `verbs`, `commandTable` or `commandRoutes`, including common
case and underscore variants. It supports inline functions, local declarations
and named relative imports. JavaScript imports prefer an exact committed file.
Other imports use TypeScript resolution against the snapshot. Writes to a handler
name, including destructuring assignments, make its initializer unreliable.
The tool reports a gap even if the write might refer to a shadowed variable.
It does not track later mutations of a registry. Computed registrations, duplicate
names within a file and unresolved handlers can also leave gaps.

Return checks cover synchronous, non-generator handlers with a direct arrow
expression or a single return statement. Calls such as `String(value)`, branches,
default or destructured parameters and other unsupported expressions stay
unknown. A literal match leaves runtime dispatch, state changes and side effects
unverified.

The tool does not infer every entry point.
Other conventions, runtime registration and other languages may be absent from
the plan. Submodule contents and source symlinks are excluded. Source is held
in memory. Use an independent list of expected commands to catch silent omissions.
