#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readSnapshot } from './snapshot.mjs';

function hasUnmetExpectations({ missing, mismatched, outcomes, calls }) {
  return missing.length || mismatched.length ||
    [outcomes, calls].some(checks => checks && (checks.mismatched.length || checks.unknown.length));
}

async function main() {
  if (process.argv[2] === 'coordinate') {
    const { coordinateCLI } = await import('./coordinator/cli.mjs');
    return coordinateCLI(process.argv.slice(3));
  }
  if (process.argv[2] === 'bench') {
    const { benchmarkCLI } = await import('./bench-cli.mjs');
    return benchmarkCLI(process.argv.slice(3));
  }
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      ref: { type: 'string', default: 'HEAD' },
      entry: { type: 'string' },
      expect: { type: 'string' },
      evidence: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(`Compare methods on identical frozen cases:
  audit-tools bench demo
  audit-tools bench --help

Coordinate independent functional reviews:
  audit-tools coordinate start INPUT --state DIR
  audit-tools coordinate --help

Inspect one command registry or repository:
  audit-tools [repository] [--ref revision] [--entry path] [--expect file] [--evidence]
Read a committed JS/TS snapshot. Print JSON review questions and coverage gaps.
--entry     Limit registration discovery to this repository-relative path
--expect    Compare a JSON list of {entry, name, handler} after discovery.
            Add returns for a constant or cases for inputs, e.g. [{"args":[42],"returns":"42"}].
            Use strings, booleans, null, safe integers or finite fractions.
            Add awaits: {from, name, options} for a directly awaited named relative import.
            Mismatched or unknown requested returns or calls exit 1.
--evidence  Include each cited source line once`);
    return;
  }
  if (positionals.length > 1) throw new Error('Provide a single Git repository');
  const snapshot = await readSnapshot(positionals[0] ?? '.', values.ref);
  const { planReview, compareInventory } = await import('./plan.mjs');
  const plan = planReview(snapshot, { entry: values.entry, evidence: values.evidence });
  const comparison = values.expect === undefined ? undefined :
    compareInventory(plan, JSON.parse(await readFile(values.expect, 'utf8')));
  console.log(JSON.stringify({ ...plan, comparison }, null, 2));
  if (plan.gaps.length || (comparison && hasUnmetExpectations(comparison))) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
