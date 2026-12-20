#!/usr/bin/env bash
set -euo pipefail

# Install outside the checkout so missing files and dependencies cannot be
# supplied by the source tree. Leave the tested tarball for the publish step.
dir=$1
tarball=$(npm pack --silent --ignore-scripts --pack-destination "$dir")
npm install --prefix "$dir/consumer" --ignore-scripts --no-audit --no-fund "$dir/$tarball"
bin="$dir/consumer/node_modules/.bin"
"$bin/audit-code" --help
"$bin/audit-tools" . --entry examples/commands.ts --expect examples/expected.json --evidence
"$bin/audit-tools" bench demo --out "$dir/benchmark-results.json"
node -e '
  const report = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  if (report.incomplete || report.pairs.length !== 8) throw Error("Incomplete packed demo")
' "$dir/benchmark-results.json"

example="$dir/consumer/node_modules/audit-tools/examples"
"$bin/audit-tools" coordinate start "$example/coordinator.json" \
  --state "$dir/review" --worker "$example/coordinator-worker.mjs" > "$dir/review-results.json"
node -e '
  const run = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  if (!run.complete || run.findings.length !== 1 || !run.leads[0]?.answer) throw Error("Incomplete packed review")
' "$dir/review-results.json"

# Exercise the packaged Python grammar and the independent review path without a worker.
cat > "$dir/mixed.json" <<'JSON'
{"task":"Check the doubling rule.","files":[
  {"path":"operations/double.py","text":"def double(n):\n    return n * 2\n"},
  {"path":"operations/double.custom","text":"double n = n + n"}
]}
JSON
"$bin/audit-tools" coordinate start "$dir/mixed.json" --state "$dir/mixed" > "$dir/packet.json"
node -e '
  const fs = require("node:fs")
  const assert = require("node:assert/strict")
  const [input, request] = process.argv.slice(1).map(p => JSON.parse(fs.readFileSync(p, "utf8")))
  const { path, text } = input.files.find(f => f.path === request.focus)
  const lines = text.split("\n").length - Number(text.endsWith("\n"))
  assert.deepEqual(Object.keys(request).slice(0, 3), ["task", "settings", "files"])
  assert.deepEqual(request.files, [{ index: 0, path, lines, spans: [[1, lines, text]] }])
  assert.ok(request.requestId && request.phase === "read")
' "$dir/mixed.json" "$dir/packet.json"
request=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).requestId' "$dir/packet.json")
"$bin/audit-tools" coordinate source --state "$dir/mixed" --request "$request" --paths double > "$dir/names.json"
"$bin/audit-tools" coordinate source --state "$dir/mixed" --request "$request" --symbol double > "$dir/body.json"
printf '%s\n' '[{"paths":"double"},{"symbol":"double"}]' > "$dir/queries.json"
"$bin/audit-tools" coordinate source --state "$dir/mixed" --request "$request" --query "$dir/queries.json" > "$dir/combined.json"
node -e '
  const assert = require("node:assert/strict")
  const [input, names, result, combined] = process.argv.slice(1).map(p => JSON.parse(require("node:fs").readFileSync(p, "utf8")))
  assert.deepEqual(names, [["operations/", ["double.custom", "double.py"]]])
  const installed = require("node:module").createRequire(require("node:path").resolve(process.argv[1]))
  const { expandPaths } = installed("./consumer/node_modules/audit-tools/src/coordinator/paths.mjs")
  assert.deepEqual(expandPaths(names), input.files.map(f => f.path).sort())
  assert.deepEqual(result, [{ ...input.files[0], start: 1, end: 2 }])
  assert.deepEqual(combined, { paths: names, files: result })
' "$dir/mixed.json" "$dir/names.json" "$dir/body.json" "$dir/combined.json"
printf '%s\n' '{"op":"progress"}' | "$bin/audit-tools" coordinate serve --state "$dir/mixed" > "$dir/host.jsonl"
node -e '
  const fs = require("node:fs")
  const assert = require("node:assert/strict")
  const [open, poll] = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(open.requests, [])
  assert.equal(open.progress.outstanding[0].requestId, process.argv[2])
  assert.deepEqual(poll, { ok: true, progress: open.progress })
' "$dir/host.jsonl" "$request"
"$bin/audit-tools" coordinate status --state "$dir/mixed" > "$dir/mixed-results.json"
node -e '
  const { missing } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const has = (path, kind) => missing.some(u => u.path === path && u.kind === kind)
  if (!has("operations/double.py", "function") || has("operations/double.py", "structure")) throw Error("Missing packed Python grammar")
  if (!has("operations/double.custom", "structure")) throw Error("Untracked custom format")
' "$dir/mixed-results.json"
