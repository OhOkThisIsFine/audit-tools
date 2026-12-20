import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { onlyFields, requireValue } from './evidence.mjs';
import { sourceView } from './paths.mjs';
import { isEnvelope } from './worker.mjs';

// The host retires submission.requestId and adds the new requests. While
// manual work continues the counts suffice to check that handoff. A claim
// or explicit progress read always recovers the full list, even after EOF.
export function refillProgress(progress, submission) {
  const { calls, outstanding, parked, questionsForUser } = progress;
  if (submission?.outcome !== 'accepted' || submission.reconciled || !outstanding.length ||
      outstanding.some(r => r.channel !== 'manual') ||
      questionsForUser.some(q => q.origins.includes(submission.requestId))) return progress;
  return { calls, active: outstanding.length, parked, waiting: questionsForUser.length };
}

// This channel belongs to the trusted host. Only an individual request,
// lookup result or correction belongs in a reviewer's context.
export function exchange(session, jobs, command) {
  session.assertCurrent();
  let requestId, submission;
  try {
    const op = command?.op;
    if (op === 'progress' || op === 'report') {
      onlyFields(command, ['op']);
      return op === 'progress' ? { ok: true, progress: session.progress() } : { ok: true, report: session.report() };
    }
    if (op === 'source' || op === 'next') {
      onlyFields(command, op === 'source' ? ['op', 'requestId', 'queries'] : ['op', 'requestId']);
      requestId = command.requestId;
      requireValue(session.outstanding().some(r => r.requestId === requestId), 'Unknown reservation');
      if (op === 'next') return { ok: true, request: session.next(requestId) };
      const result = sourceView(session.source(requestId, command.queries));
      return Array.isArray(result) ? { ok: true, files: result } : { ok: true, ...result };
    }
    if (op === 'validate' || op === 'submit') {
      onlyFields(command, ['op', 'value']);
      const { value } = command;
      requestId = (isEnvelope(value) ? value.reply : value)?.requestId;
      requireValue(session.outstanding().some(r => r.requestId === requestId), 'Unknown reservation');
      if (op === 'validate') {
        const remaining = session.inspect(value);
        return remaining ? { ok: true, requestId, remaining } : { ok: true, requestId };
      }
      submission = session.submitResult(value);
    } else if (op === 'answer') {
      onlyFields(command, ['op', 'value']);
      session.answer(command.value);
    } else {
      onlyFields(command, ['op']);
      requireValue(op === 'claim' || op === 'retry', 'Unknown coordinator operation');
      if (op === 'retry') session.retry();
    }
  } catch (error) {
    // I/O failures leave delivery uncertain. Stop and recover the journal.
    if (error.code) throw error;
    return typeof requestId === 'string' ? { ok: false, error: error.message, requestId }
      : { ok: false, error: error.message };
  }

  // A reply may already be durable. Never misreport a refill failure as a
  // rejected reply. Reconcile uncertain automatic work before manual claims.
  const blocked = submission?.reconciled || session.outstanding().some(r => r.channel !== 'manual');
  const requests = blocked ? [] : session.claim(jobs).requests;
  // Existing hosts can depend on the full outstanding list at every step.
  const progress = session.journalVersion === 11 ? session.progress() : refillProgress(session.progress(), submission);
  return submission ? { ok: true, submission, requests, progress } : { ok: true, requests, progress };
}

// One line in, one line out. Await backpressure so even a full checkpoint
// cannot be interleaved with a later response. EOF leaves reservations live.
export async function serve(session, jobs) {
  async function send(value) {
    if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
  }
  await send(exchange(session, jobs, { op: 'claim' }));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let command;
    try { command = JSON.parse(line); }
    catch {
      await send({ ok: false, error: 'Expected one JSON command per line' });
      continue;
    }
    await send(exchange(session, jobs, command));
  }
}
