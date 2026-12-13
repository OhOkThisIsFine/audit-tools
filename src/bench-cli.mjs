import { open, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runBenchmark, validateRun } from './benchmark.mjs';
import { freezeCases } from './corpus.mjs';
import { blind } from './judge.mjs';
import { report } from './report.mjs';

const usage = `Compare independent audit methods on the same snapshots.

audit-tools bench demo
audit-tools bench key SUITE
audit-tools bench run SUITE
audit-tools bench blind RUN
audit-tools bench score RUN --key KEY [--decisions DECISIONS]

All commands emit JSON. Use --out FILE to create a new file.
key prepares an empty target list per case without running methods.
run executes trusted Node adapters in fresh processes. Keep keys outside the target.
blind exports only anonymous cases and findings for a judge.
score checks a saved run without executing any adapter.
Exit 1 indicates failed attempts or pending judgments. Invalid input exits 2.`;

async function read(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function benchmarkCLI(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      key: { type: 'string' }, decisions: { type: 'string' }, out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !args.length) return console.log(usage);
  const [action, path] = positionals;
  if (!['run', 'blind', 'score', 'key', 'demo'].includes(action) ||
      positionals.length !== (action === 'demo' ? 1 : 2) ||
      (action === 'score' ? !values.key : values.key !== undefined || values.decisions !== undefined)) {
    throw new Error(usage);
  }

  // Reserve the destination before starting potentially metered work.
  const file = values.out === undefined ? null : await open(values.out, 'wx');
  let saved = false;
  try {
    const { output, incomplete } = await execute(action, path, values);
    const json = JSON.stringify(output, null, 2) + '\n';
    if (file) await file.writeFile(json);
    else process.stdout.write(json);
    saved = true;
    if (incomplete) process.exitCode = 1;
  } finally {
    await file?.close();
    if (file && !saved) await unlink(values.out);
  }
}

async function execute(action, path, values) {
  let output;
  let incomplete = false;
  if (action === 'demo') {
    const examples = fileURLToPath(new URL('../examples/', import.meta.url));
    const example = name => read(resolve(examples, 'benchmark' + name + '.json'));
    const run = await runBenchmark(await example(''), examples);
    output = report(run, await example('-key'), await example('-decisions'));
    incomplete = output.incomplete;
  } else {
    const data = await read(path);
    const base = dirname(resolve(path));
    if (action === 'key') {
      const cases = await freezeCases(data.cases, base);
      output = cases.map(({ id, digest }) => ({ caseId: id, digest, targets: [] }));
    } else if (action === 'run') {
      output = await runBenchmark(data, base);
      incomplete = output.attempts.some(row => row.status === 'failed');
    } else if (action === 'blind') {
      validateRun(data);
      output = blind(data);
      incomplete = data.attempts.some(row => row.status === 'failed');
    } else {
      output = report(data, await read(values.key), values.decisions === undefined ? [] : await read(values.decisions));
      incomplete = output.incomplete;
    }
  }
  return { output, incomplete };
}
