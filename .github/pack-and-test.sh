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
