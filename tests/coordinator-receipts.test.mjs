import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';
import { nodeWorker } from '../src/coordinator/worker.mjs';

const source = { path: 'a.js', text: 'export const one = 1;' };
const input = { task: 'Check the constant.', files: [source] };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review receipt '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'session');
}

function delivered(request, contextId, overrides = {}) {
  return {
    reply: { requestId: request.requestId, usage: { inputTokens: 7 },
      text: 'For `one = 1` => the value is 1. [a.js:1]' },
    receipt: { contextId, packetDigest: digest(request), truncated: false, inheritedHistory: false, ...overrides },
  };
}

test('manual handoff records exact offered source ranges, leaving context and usage unknown', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, {
    ...input, files: [source, { path: 'b.js', text: '1\r\n2\u20283\n' }, { path: 'c.js', text: '' }],
  });
  const first = session.next();
  session.submit({ requestId: first.requestId, need: ['b.js', 'c.js'] });
  const next = session.next();
  session.submit({ requestId: next.requestId, error: 'paused' });
  const report = session.report();
  assert.deepEqual(report.delivery, {
    manual: 2, automatic: 0, freshProcesses: 0, reported: 0, unknown: 2, pending: null,
  });
  assert.equal(report.metering.missing.inputTokens, 2);
  assert.equal(report.calls[0].dispatch.outcome, 'accepted');
  assert.deepEqual(report.calls[1].dispatch, {
    channel: 'manual', packetDigest: digest(next), invocationId: null, reconciled: false,
    outcome: 'failed', freshProcess: null, receipt: null, ranges: [
      { path: 'a.js', start: 1, end: 1 }, { path: 'b.js', start: 1, end: 3 }, { path: 'c.js', start: 0, end: 0 },
    ],
  });
  assert.deepEqual((await openSession(dir)).report(), report);
});

test('the host envelope stays out of blind requests and reused contexts fail across restarts', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const first = delivered(session.next(), 'isolated-one');
  session.submit(first);
  first.receipt.contextId = 'mutated';
  const resumed = await openSession(dir);
  const check = resumed.next();
  assert.equal(check.phase, 'check');
  assert.ok(!JSON.stringify(check).includes('isolated-one'));
  const report = await resumed.run(request => delivered(request, 'isolated-one'));
  assert.match(report.calls[1].error, /reused/);
  assert.equal(report.calls[0].dispatch.receipt.contextId, 'isolated-one');
  assert.equal(report.delivery.reported, 2);
  assert.equal(report.metering.usage.inputTokens, 14);
  assert.equal(resumed.next().phase, 'check');
  assert.deepEqual((await openSession(dir)).report(), report);
  const path = join(dir, '0.json');
  const entry = JSON.parse(readFileSync(path, 'utf8'));
  entry.dispatch.receipt.contextId = 'replacement';
  writeFileSync(path, JSON.stringify(entry));
  await assert.rejects(openSession(dir), /Changed journal/);
});

test('wrong, clipped, inherited and partial receipts defer the phase and retain valid usage', async () => {
  const session = await openSession(null, input);
  for (const { value, expected } of [
    { value: { packetDigest: digest('wrong') }, expected: /different packet/ },
    { value: { truncated: true }, expected: /truncated/ },
    { value: { inheritedHistory: true }, expected: /inherited/ },
    { value: { inheritedHistory: undefined }, expected: /Invalid host/ },
  ]) {
    const request = session.next();
    session.submit(delivered(request, request.requestId, value));
    assert.match(session.report().calls.at(-1).error, expected);
    assert.equal(session.next().phase, 'read');
    assert.notEqual(session.next().requestId, request.requestId);
  }
  assert.equal(session.report().metering.usage.inputTokens, 28);
  assert.equal(session.report().delivery.unknown, 1);
});

test('callback attempts are distinct, preserve bills on failure, and never imply a fresh process', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const initial = session.next();
  await session.run(request => {
    request.files[0].spans[0][2] = 'edited locally';
    throw Object.assign(new Error('provider failed'), { usage: { outputTokens: 11 } });
  }, 1);
  const report = await session.run(() => ({ usage: { inputTokens: -1 } }), 1);
  const [first, second] = report.calls.map(c => c.dispatch);
  assert.equal(first.packetDigest, digest(initial));
  assert.equal(first.channel, 'callback');
  assert.ok(first.invocationId && first.invocationId !== second.invocationId);
  assert.equal(first.freshProcess, null);
  assert.equal(report.delivery.automatic, 2);
  assert.equal(report.delivery.unknown, 2);
  assert.equal(report.metering.measured.outputTokens, 11);
  assert.equal(report.metering.missing.outputTokens, 1);
  assert.equal(report.metering.missing.inputTokens, 2);
  assert.deepEqual((await openSession(dir)).report(), report);
});

test('a fresh Node process is separate from host-reported model isolation', async t => {
  const entry = workspace(t) + '.mjs';
  const install = (body, status) => writeFileSync(entry, `
    import { readFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    const packet = readFileSync(0);
    const request = JSON.parse(packet);
    if (request.dispatch || request.receipt) process.exit(1);
    const reply = { ...${JSON.stringify(body)}, usage: { costUSD: 1 } };
    const receipt = { contextId: 'node-one', inheritedHistory: false, truncated: false,
      packetDigest: createHash('sha256').update(packet).digest('hex') };
    console.log(JSON.stringify({ reply, receipt }));
    process.exitCode = ${status};`);
  install({ error: 'provider unavailable' }, 0);
  const session = await openSession(null, input);
  const report = await session.run(nodeWorker(entry), 1);
  const call = report.calls[0];
  assert.equal(call.error, 'provider unavailable');
  assert.equal(call.dispatch.channel, 'node');
  assert.equal(call.dispatch.freshProcess, true);
  assert.equal(call.dispatch.receipt.packetDigest, call.dispatch.packetDigest);
  assert.equal(report.delivery.freshProcesses, 1);
  assert.equal(report.metering.usage.costUSD, 1);
  install({ text: 'partial response' }, 1);
  const retry = await session.run(nodeWorker(entry), 1);
  assert.match(retry.calls[1].error, /exited with 1/);
  assert.equal(retry.calls[1].dispatch.receipt.contextId, 'node-one');
  assert.equal(retry.delivery.reported, 2);
  assert.equal(retry.metering.usage.costUSD, 2);
});

test('journals before version 11 are rejected explicitly before replay', async t => {
  const dir = workspace(t);
  await openSession(dir, input);
  const path = join(dir, 'snapshot.json');
  const { frozen } = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(frozen.version, 13);
  for (const version of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    frozen.version = version;
    writeFileSync(path, JSON.stringify({ frozen, hash: digest(frozen) }));
    await assert.rejects(openSession(dir), /Unsupported journal version/);
  }
});
