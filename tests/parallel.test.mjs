import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { openSession, sourceFor } from '../src/coordinator/session.mjs';

const files = ['a.py', 'b.py'].map(path => ({ path, text: 'one = 1' }));
const full = files.map(({ path, text }, index) => ({ index, path, lines: 1, spans: [[1, 1, text]] }));
const input = { task: 'Check each constant.', files };
const text = focus => 'Reading `one` => callers get 1. [' + focus + ':1]';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'parallel review '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'session');
}

function reply(packet) {
  const { phase, focus, requestId, lines, checklist } = packet;
  if (phase !== 'assess') return { requestId, text: text(focus) };
  return { requestId, leads: [], facts: [{ read: 0, check: 0, lines, slots: [[0, checklist.count - 1]],
    conclusion: 'Reading the binding => the result is 1.' }] };
}

test('a slow reader blocks only its own assessment and a free lane refills immediately', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const started = [];
  let release = () => {};
  const blocked = new Promise(resolve => { release = () => resolve(true); });
  const running = session.run(async (p, lookup) => {
    started.push(p.focus + '/' + p.phase);
    if (p.focus === 'a.py' && p.phase === 'read') {
      const [found] = lookup(['b.py']);
      assert.deepEqual(found, files[1]);
      found.text = 'local change';
      await blocked;
    }
    return reply(p);
  }, 2);
  assert.deepEqual(started, ['a.py/read', 'a.py/check']);
  assert.throws(() => session.claim(4), /automatic/);
  assert.throws(() => session.submit(reply(session.next())), /automatic/);
  await assert.rejects(session.run(reply, 2), /Dispatch uncertain/);
  // Let the finite chain of immediately resolved worker promises drain.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started.slice(2), ['b.py/read', 'b.py/check', 'b.py/assess']);
  assert.deepEqual(session.report().decisions.map(d => d.focus), ['b.py']);
  release();
  const report = await running;
  assert.equal(report.complete, true);
  assert.equal(report.calls.length, 6);
  assert.equal(report.calls.at(-1).phase, 'assess');
  assert.deepEqual(report.calls.at(-1).paths, ['a.py', 'b.py']);
  assert.deepEqual(report.calls[0].paths, ['a.py']);
  assert.deepEqual((await openSession(dir)).report(), report);
});

test('reservations survive restart, out-of-order results and expansion of a sibling', async t => {
  const dir = workspace(t);
  let s = await openSession(dir, input);
  const [a, b, c, d] = s.claim(4).requests;
  assert.equal(new Set([a, b, c, d].map(p => p.requestId)).size, 4);
  assert.deepEqual(s.claim(4).requests, []);
  assert.equal(s.report().outstanding.length, 4);
  s.submit({ requestId: b.requestId, need: ['b.py'] });
  s.submit(reply(d));
  s = await openSession(dir);
  assert.deepEqual(s.next(a.requestId), a);
  assert.deepEqual(s.next(c.requestId), c);
  assert.throws(() => s.submit(reply(b)), /Stale/);
  const [expanded] = s.claim(4).requests;
  assert.equal(expanded.phase, 'check');
  assert.deepEqual(expanded.files, full);
  assert.notEqual(expanded.requestId, b.requestId);
  s.submit(reply(c));
  const [assessB] = s.claim(4).requests;
  assert.equal(assessB.focus, 'b.py');
  assert.equal(assessB.phase, 'assess');
  assert.throws(() => sourceFor(dir, assessB.requestId, ['a.py']), /outside|exact paths|assessor/i);
  s.submit(reply(assessB));
  s.submit(reply(expanded));
  s.submit(reply(a));
  const [assessA] = s.claim(4).requests;
  assert.deepEqual(assessA.files, [full[0], { ...full[1], spans: [] }]);
  s.submit(reply(assessA));
  assert.deepEqual(s.report().calls.at(-1).dispatch.ranges, [{ path: 'a.py', start: 1, end: 1 }]);
  assert.equal(s.report().complete, true);
  assert.deepEqual((await openSession(dir)).report(), s.report());
});

test('private reads permit citations only on the requesting role and remain recoverable', async t => {
  const dir = workspace(t);
  let s = await openSession(dir, input);
  const [left, right] = s.claim(2).requests;
  const both = text('a.py') + ' ' + text('b.py');
  assert.deepEqual(sourceFor(dir, left.requestId, ['b.py']), [files[1]]);
  s = await openSession(dir);
  assert.deepEqual(s.next(right.requestId), right);
  assert.throws(() => s.submit({ requestId: right.requestId, text: both }), /outside/);
  s.submit({ requestId: left.requestId, text: both });
  assert.throws(() => sourceFor(dir, left.requestId, ['b.py']), /outstanding/);
  s.submit(reply(right));
  assert.deepEqual(s.next().files, full);
  const first = s.report().calls[0];
  assert.deepEqual(first.dispatch.consulted, ['b.py']);
  assert.deepEqual(first.dispatch.ranges.at(-1), { path: 'b.py', start: 1, end: 1 });
  assert.deepEqual((await openSession(dir)).next(), s.next());
});

test('a leftover dispatch marker cannot authorize lookup after acceptance', async t => {
  const dir = workspace(t);
  const s = await openSession(dir, input);
  s.submit(reply(s.next()));
  const [left, right] = s.claim(2).requests;
  const marker = join(dir, 'sent-' + right.requestId + '.json');
  const sent = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(sent.ordinal, 1);
  s.submit(reply(left));
  assert.deepEqual(sourceFor(dir, right.requestId, ['a.py']), [files[0]]);
  s.submit(reply(right));
  // Simulate interruption after the journal append but before marker removal.
  writeFileSync(marker, JSON.stringify(sent));
  assert.throws(() => sourceFor(dir, right.requestId, ['a.py']), /outstanding/);
  delete sent.ordinal;
  writeFileSync(marker, JSON.stringify(sent));
  assert.throws(() => sourceFor(dir, right.requestId, ['a.py']), /Changed dispatch marker/);
});

test('an uncloneable callback reply preserves its bill and lets siblings finish', async t => {
  const dir = workspace(t);
  const s = await openSession(dir, input);
  const partial = await s.run(p => p.focus === 'a.py' && p.phase === 'read'
    ? { requestId: p.requestId, text: () => {}, usage: { inputTokens: 4 } } : reply(p), 2);
  assert.equal(partial.calls.filter(c => c.error).length, 1);
  assert.equal(partial.metering.measured.inputTokens, 4);
  assert.deepEqual(partial.outstanding, []);
  assert.deepEqual(partial.decisions.map(d => d.focus), ['b.py']);
  const resumed = await openSession(dir);
  assert.equal((await resumed.run(reply, 2)).complete, true);
});

test('two failed parallel workers are both billed and neither is retried in a loop', async t => {
  const dir = workspace(t);
  const s = await openSession(dir, input);
  const partial = await s.run(p => p.focus === 'a.py'
    ? { error: 'offline', usage: { outputTokens: 5 } } : reply(p), 2);
  assert.equal(partial.pending, 1);
  assert.equal(partial.calls.filter(c => c.error).length, 2);
  assert.equal(partial.metering.measured.outputTokens, 10);
  const again = await openSession(dir);
  const done = await again.run(reply, 2);
  assert.equal(done.complete, true);
  assert.equal(new Set(done.calls.map(c => c.requestId)).size, 8);
});

test('independent readers can finish in reverse order for unsupported languages', async () => {
  const s = await openSession(null, { task: input.task, files: [{ path: 'a.rule', text: 'one = 1' }] });
  const [read, check] = s.claim(2).requests;
  for (const p of [check, read]) {
    assert.deepEqual(s.next(p.requestId), p);
    s.submit({ ...reply(p), structure: { kind: 'source', basis: 'Single binding',
      units: [['expression', 1, 1, 'bind name']] } });
  }
  const [assess] = s.claim(2).requests;
  assert.ok('checklist' in assess && expandChecklist(assess.checklist).some(u => u[1] === 'expression'));
  s.submit(reply(assess));
  assert.equal(s.report().complete, true);
});

test('user clarification holds its own role, preserves blind work and still requires evidence', async t => {
  const dir = workspace(t);
  const s = await openSession(dir, input);
  const ask = 'Is the value specified in whole units? The caller rounds it.';
  const partial = await s.run(p => p.focus === 'a.py' && p.phase === 'read'
    ? { requestId: p.requestId, ask } : reply(p), 2);
  assert.ok(partial.unresolved.some(line => line.includes(ask)));
  assert.deepEqual(partial.decisions.map(d => d.focus), ['b.py']);
  assert.equal(partial.complete, false);
  assert.equal(partial.dependenciesReconciled, false);
  const [q] = partial.questionsForUser;
  assert.equal(q.question, ask);
  const resumed = await openSession(dir);
  assert.equal(resumed.next(), null);
  assert.throws(() => resumed.answer({ requestId: q.requestId, answer: ' ' }), /Expected a user answer/);
  const value = { requestId: q.requestId, answer: 'Yes, use whole units.' };
  resumed.answer(value);
  assert.throws(() => resumed.answer(value), /already answered/);
  const r = await openSession(dir);
  assert.equal(r.report().complete, false);
  const p = r.next();
  assert.notEqual(p.requestId, q.requestId);
  assert.equal(p.phase, 'read');
  assert.deepEqual(p.clarifications, [{ question: ask, answer: value.answer }]);
  assert.throws(() => r.submit({ requestId: p.requestId, ask }), /already asked/);
  r.submit(reply(p));
  assert.deepEqual(r.next().clarifications, p.clarifications);
  const id = r.next().requestId;
  r.submit({ requestId: id, ask: 'Is the behavior intentional?' });
  r.answer({ requestId: id, answer: 'Yes.' });
  assert.equal(r.next().phase, 'assess');
  assert.equal(r.next().clarifications.length, 2);
  r.submit(reply(r.next()));
  assert.equal(r.report().complete, true);
  assert.deepEqual((await openSession(dir)).report(), r.report());
});

test('concurrent identical questions on one assignment need one user reply', async () => {
  const s = await openSession(null, { ...input, files: [files[0]] });
  const [a, b] = s.claim(2).requests;
  const ask = 'Which units apply here?';
  s.submit({ requestId: a.requestId, ask });
  assert.deepEqual(s.next(b.requestId), b);
  s.submit({ requestId: b.requestId, ask });
  assert.equal(s.report().questionsForUser.length, 1);
  s.answer({ requestId: a.requestId, answer: 'Miles.' });
  const { requests } = s.claim(2);
  assert.equal(requests.length, 2);
  for (const p of requests) assert.deepEqual(p.clarifications, [{ question: ask, answer: 'Miles.' }]);
});
