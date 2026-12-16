import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { nodeWorker, usageSummary, validateUsage } from '../src/coordinator/worker.mjs';

function worker(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'worker test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'worker.mjs');
  writeFileSync(path, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const request = JSON.parse(readFileSync(0, 'utf8'));
    ${body}`);
  return nodeWorker(relative(process.cwd(), path));
}

test('every call gets its exact input, a fresh process and an empty working directory', async t => {
  const run = worker(t, `
    writeFileSync('marker', 'used', {flag:'wx'});
    console.log(JSON.stringify({text: request.text, cwd: process.cwd(), usage: {inputTokens: 0}}));
  `);
  const text = 'α\r\n".*\n';
  const first = await run({ text });
  assert.deepEqual(first, { text, cwd: first.cwd, usage: { inputTokens: 0 } });
  assert.equal(existsSync(first.cwd), false);
  const second = await run({ text: 'another' });
  assert.equal(second.text, 'another');
  assert.notEqual(first.cwd, second.cwd);
});

test('failed calls preserve valid bills but never return partial successes', async t => {
  const run = worker(t, `
    console.log(JSON.stringify(request.reply));
    process.exitCode = request.exit;
  `);
  const usage = { inputTokens: 42, cachedInputTokens: 21 };
  assert.deepEqual(await run({ reply: { error: 'unavailable', usage }, exit: 0 }), { error: 'unavailable', usage });
  assert.deepEqual(await run({ reply: { text: 'done', usage }, exit: 7 }), { error: 'Worker exited with 7', usage });
  assert.deepEqual(await run({ reply: { usage }, exit: 0 }), { error: 'Expected a worker response object', usage });
  assert.match((await run({ reply: [], exit: 0 })).error, /response object/);
  assert.match((await run({ reply: { text: 'done', usage: { words: 2 } }, exit: 0 })).error, /words/);
  const malformed = worker(t, "console.log('invalid JSON')");
  assert.ok((await malformed({})).error);
});

test('metering reports measured subtotals separately from complete metrics, overall and by phase', () => {
  assert.deepEqual(usageSummary([]), { usage: {}, measured: {}, missing: {}, byPhase: {} });
  const report = usageSummary([
    { phase: 'read', usage: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 2, costUSD: 0.25 } },
    { phase: 'check', error: 'failed', usage: { inputTokens: 0, costUSD: 0 } },
    { phase: 'check', usage: { inputTokens: 5, outputTokens: 1, retries: 1, costUSD: 0.5 } },
  ]);
  assert.deepEqual(report.usage, { inputTokens: 15, costUSD: 0.75 });
  assert.deepEqual(report.measured, { ...report.usage, cachedInputTokens: 3, outputTokens: 3, retries: 1 });
  assert.deepEqual(report.missing, { cachedInputTokens: 2, outputTokens: 1, retries: 2, toolCalls: 3 });
  assert.equal(report.byPhase.check.calls, 2);
  assert.deepEqual(report.byPhase.check.usage, { inputTokens: 5, costUSD: 0.5 });
  assert.equal(report.byPhase.read.usage.cachedInputTokens, 3);
  const incomplete = usageSummary([{ phase: 'check', usage: { outputTokens: 0 } }, { phase: 'check' }]);
  assert.deepEqual(incomplete.usage, {});
  assert.deepEqual(incomplete.measured, { outputTokens: 0 });
  assert.equal(incomplete.byPhase.check.missing.outputTokens, 1);
});

test('reject invalid counters, inconsistent cache totals and overflow across phases', () => {
  for (const value of [false, [], { words: 1 }, { toolCalls: -1 }, { inputTokens: 0.5 },
    { inputTokens: 2, cachedInputTokens: 3 }, { retries: '1' }, { costUSD: Infinity }]) {
    assert.throws(() => validateUsage(value));
  }
  for (const [key, value] of [['inputTokens', Number.MAX_SAFE_INTEGER], ['costUSD', Number.MAX_VALUE]]) {
    const calls = ['read', 'check'].map(phase => ({ phase, usage: { [key]: value } }));
    assert.throws(() => usageSummary(calls), /overflow/);
  }
});
