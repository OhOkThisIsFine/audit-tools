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
