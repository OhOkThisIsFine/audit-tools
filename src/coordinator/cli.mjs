import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openSession } from './session.mjs';
import { nodeWorker } from './worker.mjs';

const usage = `Coordinate independent functional reviews of a frozen snapshot.

audit-tools coordinate start INPUT --state DIR [--worker SCRIPT]
audit-tools coordinate next --state DIR [--worker SCRIPT]
audit-tools coordinate submit REPLY --state DIR [--worker SCRIPT]
audit-tools coordinate retry --state DIR [--worker SCRIPT]
audit-tools coordinate status --state DIR

start creates DIR. Keep it private. INPUT is JSON with task, optional settings
and either files or repository and ref. Repository paths are relative to INPUT.
next prints the current JSON request. submit accepts a JSON reply with its
requestId and prints the next request or final report. Use separate readers.
retry reopens parked questions and coverage gaps for fresh review.
--worker runs a trusted Node script for each request and prints the report.
status prints the report without dispatching work. Inspect complete for gaps.`;

export async function coordinateCLI(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      state: { type: 'string' }, worker: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !args.length) return console.log(usage);
  const [action, path] = positionals;
  const takesFile = action === 'start' || action === 'submit';
  if ((!takesFile && !['next', 'retry', 'status'].includes(action)) ||
      positionals.length !== (takesFile ? 2 : 1) || !values.state?.trim() ||
      (values.worker !== undefined && (!values.worker.trim() || action === 'status'))) {
    throw new Error(usage);
  }

  const data = takesFile ? JSON.parse(await readFile(path, 'utf8')) : undefined;
  if (takesFile && (!data || typeof data !== 'object' || Array.isArray(data))) {
    throw new Error('Expected a JSON object in ' + path);
  }
  if (action === 'start' && typeof data.repository === 'string' && data.repository.trim()) {
    data.repository = resolve(dirname(path), data.repository);
  }
  const session = await openSession(resolve(values.state), action === 'start' ? data : undefined);
  if (action === 'submit') session.submit(data);
  if (action === 'retry') session.retry();
  let output;
  if (action === 'status') output = session.report();
  else if (values.worker) output = await session.run(nodeWorker(resolve(values.worker)));
  else output = session.next() ?? session.report();
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
}
