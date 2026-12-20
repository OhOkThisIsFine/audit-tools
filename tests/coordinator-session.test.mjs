import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';
import { exchange } from '../src/coordinator/host.mjs';

const task = 'Check the constant.';
const source = { path: 'a.js', text: 'export const one = 1;' };
const input = { task, files: [source] };

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'durable review '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'session');
}

function respond(request) {
  const { requestId, phase, focus } = request;
  const usage = { inputTokens: 1 };
  const conclusion = 'The binding `one = 1` => callers receive the number 1.';
  if (phase !== 'assess') return { requestId, usage, text: conclusion + ' [' + focus + ':1]' };
  const { lines, checklist } = request;
  const fact = { read: 0, check: 0, conclusion, lines, slots: checklist.count ? [[0, checklist.count - 1]] : [] };
  return { requestId, usage, facts: [fact], leads: [] };
}

test('replay restores the exact next packet and final decisions without redispatch', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const first = respond(session.next());
  const other = await openSession(null, input);
  assert.throws(() => other.submit(first), /requestId/);
  session.submit(first);
  const resumed = await openSession(dir);
  assert.throws(() => resumed.submit(first), /requestId/);
  assert.deepEqual(resumed.next(), session.next());
  assert.deepEqual(resumed.report(), session.report());
  const replies = [];
  const result = await resumed.run(request => {
    const reply = respond(request);
    replies.push(reply);
    return reply;
  });
  assert.equal(result.complete, true);
  assert.equal(result.calls.length, 3);
  // A provider may reuse or mutate its own output after the call.
  replies.at(-1).facts.length = 0;
  replies.at(-1).usage.inputTokens++;
  assert.deepEqual(resumed.report(), result);
  const finished = await openSession(dir);
  assert.equal(finished.next(), null);
  assert.deepEqual(await finished.run(assert.fail), result);
});

test('editing a persisted response or snapshot prevents replay', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  session.submit(respond(session.next()));
  const edit = (name, change) => {
    const path = join(dir, name + '.json');
    const entry = JSON.parse(readFileSync(path, 'utf8'));
    change(entry);
    writeFileSync(path, JSON.stringify(entry));
  };
  edit('0', entry => entry.reply.usage.inputTokens++);
  await assert.rejects(openSession(dir), /Changed journal/);
  edit('snapshot', entry => entry.frozen.item.files[0].text = '');
  await assert.rejects(openSession(dir), /Changed snapshot/);
});

test('metered failure preserves completed siblings and resumes the failed phase with a new ID', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, { task, files: [source, { ...source, path: 'b.js' }] });
  const partial = await session.run(request => request.focus === 'a.js' && request.phase === 'check'
    ? { error: 'provider unavailable', usage: { inputTokens: 10 } } : respond(request));
  assert.equal(partial.complete, false);
  assert.equal(partial.pending, 1);
  assert.equal(partial.calls[1].error, 'provider unavailable');
  assert.deepEqual(partial.decisions.map(d => d.focus), ['b.js']);
  const resumed = await openSession(dir);
  assert.deepEqual(resumed.report(), partial);
  assert.equal(resumed.next().phase, 'check');
  assert.notEqual(resumed.next().requestId, partial.calls[1].requestId);
  const result = await resumed.run(respond);
  assert.equal(result.complete, true);
  assert.equal(result.metering.usage.inputTokens, 16);
  assert.deepEqual(result.decisions.map(d => d.focus), ['b.js', 'a.js']);
});

test('interrupted dispatch requires reconciliation before automatic processing can resume', async t => {
  const dir = workspace(t);
  const original = await openSession(dir, input);
  const url = new URL('../src/coordinator/session.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { openSession } = await import(process.argv[1]);
    const session = await openSession(process.argv[2]);
    await session.run(() => process.exit(0));
  `, url, dir], { windowsHide: true });
  const resumed = await openSession(dir);
  assert.equal(resumed.report().dispatchUncertain, true);
  await assert.rejects(resumed.run(assert.fail), /Dispatch uncertain/);
  assert.deepEqual(resumed.next(), original.next());
  const pending = resumed.report().delivery.pending;
  assert.ok(pending.invocationId);
  assert.deepEqual(exchange(resumed, 2, { op: 'claim' }).requests, []);
  const reply = respond(original.next());
  assert.equal(exchange(resumed, 2, { op: 'validate', value: reply }).ok, false);
  const recorded = exchange(resumed, 2, { op: 'submit', value: reply });
  assert.equal(recorded.submission.reconciled, true);
  assert.deepEqual(recorded.requests, []);
  const { dispatch } = resumed.report().calls[0];
  assert.equal(dispatch.invocationId, pending.invocationId);
  assert.equal(dispatch.reconciled, true);
  assert.equal((await resumed.run(respond)).complete, true);
});

test('a stalled coverage pass parks without looping and a later retry survives replay', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const partial = await session.run(job => {
    const reply = respond(job);
    if (reply.facts) {
      reply.facts[0].slots = [];
      reply.facts[0].lines = [];
    }
    return reply;
  });
  assert.equal(partial.complete, false);
  assert.equal(partial.pending, 0);
  assert.equal(partial.parked.length, 1);
  session.retry();
  const restarted = await openSession(dir);
  assert.deepEqual(restarted.next(), session.next());
  assert.equal((await restarted.run(respond)).complete, true);
  assert.deepEqual((await openSession(dir)).report(), restarted.report());
});

test('a Git exclusion survives replay even with all supplied units credited', async t => {
  const repository = workspace(t);
  execFileSync('git', ['init', '--bare', '-q', repository], { windowsHide: true });
  const git = (args, data = '') => execFileSync('git', ['-C', repository,
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { input: data, encoding: 'utf8', windowsHide: true }).trim();
  const blob = data => git(['hash-object', '-w', '--stdin'], data);
  const tree = git(['mktree'], '100644 blob ' + blob(source.text) + '\ta.js\n100644 blob ' + blob('\0') + '\tb.bin\n');
  const ref = git(['commit-tree', tree, '-m', 'snapshot']);
  const dir = workspace(t);
  const session = await openSession(dir, { task, repository, ref });
  const result = await session.run(respond);
  assert.equal(result.commit, ref);
  assert.equal(result.missing.length, 0);
  assert.equal(result.complete, false);
  assert.match(result.unresolved.join(' '), /b.bin.*binary/);
  assert.deepEqual((await openSession(dir)).report(), result);
});
