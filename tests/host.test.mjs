import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exchange } from '../src/coordinator/host.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const input = { task: 'Check the constant.', files: [{ path: 'a.js', text: 'export const one = 1;' }] };
const text = 'Reading `one` => 1. [a.js:1]';
const digest = request => createHash('sha256').update(JSON.stringify(request)).digest('hex');
const claim = { op: 'claim' };
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'persistent host '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'session');
}

test('progress and private operations never need a full report or dispatch an unreserved role', async () => {
  const session = await openSession(null, input);
  const host = command => exchange({ ...session, report: assert.fail }, 1, command);
  const { requestId } = session.next();
  for (const command of [{ op: 'source', requestId, queries: ['a.js'] }, { op: 'next', requestId },
    { op: 'submit', value: { requestId, text } }, { op: 'validate', value: { requestId, text } }]) {
    assert.equal(host(command).ok, false);
    assert.deepEqual(session.outstanding(), []);
  }
  const first = host(claim);
  assert.equal(first.requests[0].requestId, requestId);
  assert.deepEqual(host({ op: 'progress' }).progress, first.progress);
  assert.equal(host({ op: 'submit', value: { requestId, text }, extra: true }).ok, false);
  assert.equal(host({ op: 'submit', value: { requestId, text } }).requests[0].phase, 'check');
});

test('routine refills count active work even when no new assignment is ready', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const host = command => exchange(session, 2, command);
  const [left, right] = host(claim).requests;
  const submit = ({ requestId }) => host({ op: 'submit', value: { requestId, text } });
  const waiting = submit(right);
  assert.deepEqual(waiting.requests, []);
  assert.deepEqual(waiting.progress, { calls: 1, active: 1, parked: 0, waiting: 0 });
  const comparing = submit(left);
  assert.deepEqual(comparing.progress, { calls: 2, active: 1, parked: 0, waiting: 0 });
  assert.equal(comparing.requests[0].phase, 'assess');
  const progress = host({ op: 'progress' }).progress;
  assert.deepEqual(host(claim), { ok: true, requests: [], progress });

  // A lost refill can be reconstructed without dispatching the assessor twice.
  const restarted = await openSession(dir);
  const recovered = exchange(restarted, 2, claim);
  assert.deepEqual(recovered, { ok: true, requests: [], progress });
  const [{ requestId }] = recovered.progress.outstanding;
  assert.deepEqual(exchange(restarted, 2, { op: 'next', requestId }).request, comparing.requests[0]);
});

test('new and merged owner questions surface in full, then count while unrelated work proceeds', async () => {
  const other = { path: 'b.js', text: input.files[0].text };
  const session = await openSession(null, { ...input, files: [...input.files, other] });
  const host = command => exchange(session, 2, command);
  const [left, right] = host(claim).requests;
  const ask = 'Which unit is intended?';
  const question = ({ requestId }) => host({ op: 'submit', value: { requestId, ask } });
  const first = question(left);
  assert.equal(first.progress.questionsForUser[0].question, ask);
  const second = question(right);
  assert.deepEqual(second.progress.questionsForUser[0].origins, [left.requestId, right.requestId]);
  const { requestId } = first.requests[0];
  const accepted = host({ op: 'submit', value: { requestId, text: text.replace('a.js', 'b.js') } });
  assert.deepEqual(accepted.progress, { calls: 3, active: 1, parked: 0, waiting: 1 });
  assert.deepEqual(host({ op: 'progress' }).progress.questionsForUser, second.progress.questionsForUser);
  const answered = host({ op: 'answer', value: { requestId: left.requestId, answer: 'Miles' } });
  assert.deepEqual(answered.progress.questionsForUser, []);
  assert.equal(answered.requests[0].clarifications[0].answer, 'Miles');
});

test('a stalled pass surfaces parked work and retry returns a full handoff', async () => {
  const session = await openSession(null, input);
  const host = command => exchange(session, 2, command);
  let reply = host(claim);
  const fact = { read: 0, check: 0, conclusion: 'The constant => one.' };
  for (let pass = 0; pass < 2; pass++) {
    for (const { requestId } of reply.requests) reply = host({ op: 'submit', value: { requestId, text } });
    const [{ requestId }] = reply.requests;
    reply = host({ op: 'submit', value: { requestId, facts: [fact], leads: [] } });
  }
  assert.deepEqual(reply.requests, []);
  assert.deepEqual(reply.progress, session.progress());
  assert.equal(reply.progress.complete, false);
  assert.equal(reply.progress.parked, 1);
  const retry = host({ op: 'retry' });
  assert.deepEqual(retry.progress, session.progress());
  assert.equal(retry.progress.parked, 0);
  assert.equal(retry.requests.length, 2);
});

test('a billed failure is recorded once and never returned for same-context correction', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const [{ requestId }] = exchange(session, 2, claim).requests;
  const value = {
    reply: { requestId, text: 'Incomplete.', usage: { outputTokens: 9 } },
    receipt: { contextId: 'one', inheritedHistory: false, truncated: false, packetDigest: digest(session.next(requestId)) },
  };
  const response = exchange(session, 2, { op: 'submit', value });
  assert.equal(response.ok, true);
  assert.equal(response.submission.outcome, 'failed');
  assert.match(response.submission.error, /paragraph 0/);
  assert.equal(response.progress.failed, 1);
  assert.notEqual(response.requests[0].requestId, requestId);
  // Simulate a lost response. Reopening must never dispatch a paid attempt twice.
  const recovered = await openSession(dir);
  assert.deepEqual(exchange(recovered, 2, claim).requests, []);
  assert.equal(exchange(recovered, 2, { op: 'submit', value }).ok, false);
  assert.equal(recovered.report().metering.usage.outputTokens, 9);
  assert.deepEqual(recovered.progress(), response.progress);
});

test('one correction lists independent assessment errors without committing partial credit', async () => {
  const session = await openSession(null, input);
  const host = command => exchange(session, 2, command);
  const [first, second] = host(claim).requests;
  for (const { requestId } of [first, second]) host({ op: 'submit', value: { requestId, text } });
  const p = session.next();
  const fact = { read: 0, check: 0, conclusion: 'The constant => one.', lines: p.lines, slots: [[0, p.checklist.count - 1]] };
  const value = { requestId: p.requestId, leads: [], facts: [fact, { ...fact, read: 1 }, { ...fact, check: 2 }] };
  const before = session.report();
  for (const op of ['validate', 'submit']) {
    const error = host({ op, value });
    assert.equal(error.ok, false);
    assert.match(error.error, /Fact 1 .*Unknown read paragraph\nFact 2 .*Unknown check paragraph/);
    assert.deepEqual(session.report(), before);
  }
  const unmatched = host({ op: 'validate', value: { ...value, facts: [] } });
  assert.match(unmatched.error, /Unaccounted read paragraph 0\nUnaccounted check paragraph 0/);
  value.facts = [fact];
  assert.equal(host({ op: 'validate', value }).ok, true);
  assert.deepEqual(session.report(), before);
  assert.equal(host({ op: 'submit', value }).progress.complete, true);
});

test('the persistent host stops on a competing writer or a changed active reservation', async t => {
  for (const change of ['append', 'claim', 'marker']) {
    const dir = workspace(t);
    const s = await openSession(dir, input);
    const [{ requestId }] = exchange(s, 1, claim).requests;
    const other = await openSession(dir);
    if (change === 'append') other.submit({ requestId, text });
    if (change === 'claim') other.claim(2);
    if (change === 'marker') writeFileSync(join(dir, 'sent-' + requestId + '.json'), '{}');
    assert.throws(() => exchange(s, 1, { op: 'source', requestId, queries: ['a.js'] }), /Reopen|marker/);
    assert.throws(() => exchange(s, 1, { op: 'submit', value: { requestId, text } }), /Reopen|marker/);
  }
});
