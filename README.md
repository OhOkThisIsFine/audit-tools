# Operation Auditor

Which commands did the review plan miss? Can the right handler return the wrong
value? The auditor reads a frozen Git tree, finds static command registries,
traces handlers and produces one review question per resolved command. An
independent inventory can expose missing commands, wrong handlers, incorrect
results for specific inputs and calls that request the wrong operation.

## Try it

Use Git and Node.js 22.14 or newer. To audit the current Git repository once, run

```sh
npx audit-tools@0.58.0 .
```

For repeated use, install the CLI globally.

```sh
npm install --global audit-tools
audit-tools /path/to/repo
```

Starting with 0.58.0, `audit-tools` and `audit-code` both run Operation Auditor.
The command options and JSON output have changed. If you need the previous
workflow or `remediate-code`, install `audit-tools@0.57.39`.

### Run the example from source

Clone the release so the auditor can read its Git history. A downloaded
source archive lacks the commit needed for this example. To try the newer
registry write checks, named re-exports and awaited calls on `main`, omit
`--branch v0.58.0` from the clone command.

```sh
git clone --branch v0.58.0 https://github.com/OhOkThisIsFine/audit-tools.git
cd audit-tools
npm ci
npm run verify
node src/cli.mjs . --entry examples/commands.ts --expect examples/expected.json --evidence
```

The JSON contains three questions, three matched registrations and four
matched outcomes. In `comparison.outcomes.matched`, `show` formats both `0`
and `42`, `preview` formats `-2.5`, and `status` returns `"ready"`. The report
cites one copy of the formatter's source for all three formatting cases.

## Command options

The auditor reads committed files at HEAD by default and never runs the
target's code. It reads the `--expect` file from disk relative to the current
working directory, even when `--ref` selects an earlier commit. Use `--help`
for the complete command line.

| Option | Effect |
| --- | --- |
| `--ref revision` | Resolve a commit, branch or tag once before reading files. |
| `--entry path` | Look for registrations in one repository-relative file. Imports can still resolve elsewhere in the same commit. |
| `--expect file` | Read an independent JSON array after discovery. Each row needs `entry`, `name` and `handler` strings. Add `returns` or `cases` for results and `awaits` for an async call. Paths are relative to the Git root. |
| `--evidence` | Include cited source lines. Overlapping ranges in the same file appear once. |

## Read the results

Each operation has a command name, a registration and a handler with inclusive
one-based line numbers. For a re-exported handler, `reExports` lists the
forwarding statements in the order followed from the registration to the
implementation. The question asks what outcome the contract requires.
The inventory reports files read, declared commands, assigned questions and the
UTF-8 size of the deduplicated excerpts using LF separators. No model is called.

With `--expect`, `comparison.matched` counts commands found under the expected
entry and name with the expected handler path. A handler can match even when
its result is wrong. Look in `comparison.outcomes` for the individual return
checks. When a row requests `awaits`, `comparison.calls` reports the call
checks separately. Additional commands are informational because the inventory
may cover only part of the repository. Every question still needs review.

### Check results for specific inputs

The first row of [the inventory](examples/expected.json) supplies two examples
for the same command. A formatter hardcoded to return `"0"` passes the first
case and fails the second, even though the handler path is correct in both.

```json
{
  "entry": "examples/commands.ts", "name": "show", "handler": "examples/format.ts",
  "cases": [{ "args": [0], "returns": "0" }, { "args": [42], "returns": "42" }]
}
```

Use one inventory row per entry and command name. Each case supplies an array
of positional arguments and an expected return. The list of cases must be
nonempty and each argument list unique within the row. The report keeps the
arguments with each result, so a command can have both matches and mismatches.
Unknown fields in a row or case are input errors. This catches misspellings
that would otherwise skip a requested check.

For an input-independent result, use `returns` alone.

```json
{ "entry": "examples/commands.ts", "name": "status", "handler": "examples/commands.ts", "returns": "ready" }
```

Each operation's `returnEvidence` records a literal value, a zero-based
`argumentIndex` with any conversion, or a reason the result is unknown.
Discovery reads only the snapshot. Comparison applies the supplied arguments
afterward. Supply only `entry`, `name` and `handler` to check registration alone.

Arguments and expected returns can be `null`, strings, booleans or finite
JavaScript numbers. Integers must be in the safe integer range because JSON
parsing can round larger values. Fractions use JavaScript floating-point
precision. The comparison preserves types, so the string `"42"` differs from
the number `42`.

| Outcome | Meaning |
| --- | --- |
| `matched` | The handler path and the result both match the expectation. |
| `mismatched` | The handler returns a different value. The report includes both values and the source location. |
| `unknown` | The command is missing, the handler path differs, an argument is missing, or the expression is unsupported. Each row explains why. |

The [CLI regression test](tests/snapshot.test.mjs) holds the inventory fixed
across commits. Changing just `return 'busy'` to `return 'ready'` moves the
outcome from `mismatched` to `matched`. Both reports identify the same handler.
To compare your own revisions, run the command twice with different `--ref`
values and the same `--expect` file. Keep the commit and cited lines together.

### Check an awaited operation

Suppose the `report` command in `cli.ts` must request a summary from
`runStep`, a function exported by `steps.ts`.

```ts
import { runStep } from './steps.js';
export const commands = {
  report: async argv => { await runStep(argv, { mode: 'summary' }); }
};
```

Put the requirement in an independent inventory and keep it fixed when
comparing revisions.

```json
[
  {
    "entry": "cli.ts", "name": "report", "handler": "cli.ts",
    "awaits": { "from": "steps.ts", "name": "runStep", "options": { "mode": "summary" } }
  }
]
```

Use the implementing file and its exported name, even if the handler imports
an alias through a re-export. The handler must directly await one named
relative import, forwarding its sole plain parameter and a flat object of
literal options. The keys, types and values must match exactly in any order.
Use identifiers or quoted strings as option keys and the same primitive
values as returns. The inventory rejects `__proto__` because it has special
meaning in an object literal. Branches, additional statements, spreads,
dynamic values and unresolved imports leave the call unknown.

Changing `'summary'` to `'detail'` keeps the handler match but adds a mismatch
to `comparison.calls`. Using `argv[0]` instead adds an `unknown` with a reason.
The operation's `callEvidence` cites the await and, when resolved, the import,
any re-exports and the final export. A match establishes which call the source
requests. Whether the helper ran or produced the summary still needs review.
Requested async returns remain unknown in `comparison.outcomes`.

### Exit codes

Exit 0 means no gaps in the requested checks. Exit 1 means a discovery gap,
a missing or incorrect handler, or a mismatched or unknown requested return or call.
Exit 2 means invalid input or an execution failure.

## Boundaries

The detector looks for top-level literal tuple lists or object maps named
`commands`, `routes`, `verbs`, `commandTable` or `commandRoutes`, including common
case and underscore variants. It supports inline functions, local declarations
and named relative imports. It follows explicit named re-exports such as
`export { run as force } from './worker.js'` and separate named imports
and exports. Each step resolves relative to the file containing it. JavaScript
imports prefer an exact committed file. Other imports use TypeScript resolution
against the snapshot.

In the inventory, use the file that implements the handler as `handler`.
Two commands that reach the same function get separate questions. Their
shared source appears once with `--evidence`. Missing targets, conflicting
exports and cycles leave a gap. The detector does not follow wildcard exports,
namespace exports, type-only bindings or package imports.

A write to a handler binding can invalidate its original return. For example,
in the following registry the loop replaces `go`. The auditor reports an
unresolved handler and marks any requested return unknown.

```js
var go = () => 'ready';
for (var go of [() => 'busy']) {}
const commands = { go };
```

The same rule covers initialized `var` redeclarations and destructuring.
A bare `var go;` does not replace a value. Loop declarations with `let` or
`const` create separate bindings. Ordinary assignments are conservative and
can still cause gaps when the name is shadowed.

For an object registry, a direct write such as `commands.status = replacement`
or `delete commands['status']` makes the original handler unreliable. The report
cites the write as a gap and marks any requested result for `status` unknown.
This applies even if the write is conditional. Other keys and writes to a
separate binding with the same name leave the original handler intact.

This check covers named properties and primitive literal keys in the declaring
file. For example, `delete commands[true]` removes the key `"true"`. A default
parameter that writes to the outer registry still counts even when the function
body declares a separate local registry.

It can miss changes through aliases, dynamic keys, calls such as `Object.assign`,
whole-registry replacements and changes to tuple lists. Computed registrations,
duplicate names within a file and unresolved handlers can also leave gaps.

Return checks cover synchronous, non-generator handlers with a direct arrow
expression or a single return statement. Supported results are a literal, a
plain parameter, or `String(parameter)`. The latter assumes standard JavaScript
conversion. A reference to `String` outside a direct call or a quoted
`"String"` in the handler file could indicate a replacement. Either leaves
the conversion unknown, even for unrelated uses. The tool cannot rule out
changes to globals by other modules or dynamic code.
Branches, arbitrary calls and default or destructured parameters stay unknown.
Matching the supplied examples leaves other inputs, runtime dispatch, state
changes and side effects unverified.

The tool does not infer every entry point.
Other conventions, runtime registration and other languages may be absent from
the plan. Submodule contents and source symlinks are excluded. Source is held
in memory. Use an independent list of expected commands to catch silent omissions.
