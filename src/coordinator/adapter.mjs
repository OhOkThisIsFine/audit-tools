// A trusted external participant. The executable path is operator policy,
// never a setting from the public task.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openSession } from './session.mjs';
import { nodeWorker } from './worker.mjs';

async function participate() {
  const entry = process.env.AUDIT_REVIEW_WORKER;
  if (!entry) throw new Error('Set AUDIT_REVIEW_WORKER to a trusted Node reviewer');
  const root = process.env.AUDIT_REVIEW_RUNS;
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const session = await openSession(root ? join(root, randomUUID()) : null, input);
  const { findings, unresolved, metering, calls } = await session.run(nodeWorker(entry));
  const failed = calls.find(call => call.error !== undefined);
  if (failed) return { error: failed.error, usage: metering.usage };
  return { findings, unresolved, usage: metering.usage };
}

participate().catch(error => ({ error: error.message })).then(result => {
  process.stdout.write(JSON.stringify(result));
});
