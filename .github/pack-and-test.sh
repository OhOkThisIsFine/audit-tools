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
