import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openSession } from '../src/coordinator/session.mjs';
import { nodeWorker } from '../src/coordinator/worker.mjs';

const task = 'Review totals for ordinary orders.';
const source = { path: 'a.js', text: 'export function total(a, b) {\r\n  return a + b;\r\n}\n' };
const account = 'The only function directly adds both quantities, 1 + 2 gives 3. [a.js:1-3]';
const submit = (s, data) => s.submit({ requestId: s.next().requestId, ...data });

function decision(s, extra = {}) {
  const { lines, units } = s.next();
  return {
    facts: [{ read: 0, check: 0, lines, ids: units.map(([id]) => id),
      conclusion: 'Both inputs contribute to the only result.', ...extra }],
    leads: [],
  };
}

async function pair() {
  const session = await openSession(null, { task, files: [source] });
  submit(session, { text: account });
  submit(session, { text: 'One public calculation gives 3 for [1, 2]. [a.js:1-3]' });
  return session;
}

test('citations must belong to each reading, including independently requested files', async () => {
  const s = await openSession(null, { task, files: [source, { path: 'b.js', text: 'export const b = 2;' }] });
  const extra = 'A caller supplies two. [b.js:1]';
  assert.throws(() => submit(s, { text: extra }), /outside/);
  assert.throws(() => submit(s, { text: '[a.js:1-3]' }), /without analysis/);
  assert.throws(() => submit(s, { need: ['ghost.js'] }), /source paths/);
  submit(s, { need: ['b.js'] });
  assert.equal(s.next().files.length, 2);
  assert.throws(() => submit(s, { need: ['b.js'] }), /source paths/);
  submit(s, { text: extra });
  assert.deepEqual(s.next().files, [source]);
  assert.throws(() => submit(s, { text: extra }), /outside/);
  submit(s, { text: account });
  assert.throws(() => submit(s, decision(s)), /No common/);
  assert.equal(s.report().coverage.line.checked, 0);
});

test('an empty assurance, a citation or a declaration alone cannot fill a body', async () => {
  const s = await openSession(null, { task, files: [source] });
  submit(s, { text: 'Looks fine.' });
  submit(s, { text: account });
  assert.throws(() => submit(s, decision(s)), /No common/);
  const another = await openSession(null, { task, files: [source] });
  submit(another, { text: 'Two arguments. [a.js:1]' });
  submit(another, { text: account });
  const request = another.next();
  assert.ok('units' in request);
  const body = request.units.find(([, kind]) => kind === 'function')[0];
  assert.throws(() => submit(another, decision(another, { lines: [], ids: [body] })), /Unit outside/);
  assert.throws(() => submit(another, decision(another)), /Line outside/);
});

test('a missing operand remains open despite complete lines, function and module', async () => {
  const s = await pair();
  const request = s.next();
  assert.ok('units' in request);
  const unit = request.units.find(([, , label]) => label.startsWith('BinaryExpression'));
  const first = decision(s);
  first.facts[0].ids = first.facts[0].ids.filter(id => id !== unit[0]);
  submit(s, first);
  const { coverage, missing, complete } = s.report();
  assert.equal(complete, false);
  assert.equal(coverage.line.checked, 3);
  assert.equal(coverage.function.checked, 1);
  assert.equal(coverage.module.checked, 1);
  assert.deepEqual(missing.map(u => u.id), [unit[0]]);
  const residual = s.next();
  assert.ok('remaining' in residual);
  assert.deepEqual(residual.remaining.units, [unit]);
  assert.deepEqual(s.next().excerpts, [{ path: 'a.js', start: 2, end: 2, text: '  return a + b;\r\n' }]);
  assert.deepEqual(s.next().files, []);
  assert.throws(() => submit(s, { text: account }), /outside/);
  submit(s, { need: ['a.js'] });
  assert.deepEqual(s.next().files, [source]);
  submit(s, { text: account });
  assert.throws(() => submit(s, { text: account }), /outside/);
  submit(s, { text: '1 + 2 gives 3. [a.js:2]' });
  submit(s, decision(s));
  assert.equal(s.report().complete, true);
});

test('reviewers can raise a lead once each and a later checked answer closes both origins', async () => {
  const s = await openSession(null, { task, files: [source] });
  const leads = [{ question: 'What happens with zero items?' }];
  submit(s, { text: account, leads });
  assert.equal(s.next().question, '');
  submit(s, { text: account, leads });
  submit(s, decision(s));
  assert.equal(s.report().missing.length, 0);
  assert.equal(s.report().complete, false);
  assert.equal(s.next().question, leads[0].question);
  submit(s, { text: 'With 0 and 0 the total is 0. [a.js:1-3]' });
  submit(s, { text: 'The additive identity gives 0. [a.js:2]' });
  submit(s, decision(s)); // No answer to the specific question credited yet.
  assert.equal(s.next(), null);
  assert.equal(s.report().parked.length, 1);
  assert.equal(s.report().complete, false);
  s.retry();
  submit(s, { text: 'Both zero gives zero. [a.js:2]' });
  submit(s, { text: 'The sum is zero. [a.js:2]' });
  submit(s, decision(s, { answers: true }));
  const result = s.report();
  assert.equal(result.complete, true);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].origins.length, 2);
  assert.equal(result.leads[0].answer, result.decisions.at(-1).requestId);
});

test('a one-sided observation cannot disappear in comparison', async () => {
  const s = await openSession(null, { task, files: [source] });
  submit(s, { text: account + '\n\nDoes the result have the required units? [a.js:2]' });
  submit(s, { text: account });
  assert.throws(() => submit(s, decision(s)), /Unaccounted read/);
  const reply = decision(s);
  reply.leads.push({ question: 'Which units does the caller require?', read: 1 });
  submit(s, reply);
  assert.match(s.next().question, /units/);
  assert.equal(s.report().complete, false);
});

test('a fresh lead can cover the missing module but each decision remains explicit', async () => {
  const s = await pair();
  const first = decision(s, { finding: 'A first independent issue.' });
  const request = s.next();
  assert.ok('units' in request);
  const moduleId = request.units.find(([, kind]) => kind === 'module')[0];
  first.facts[0].ids = first.facts[0].ids.filter(id => id !== moduleId);
  first.leads.push({ question: 'Can a preceding call change this result?' });
  assert.throws(() => submit(s, { ...first, unresolved: ['unknown'] }), /Unexpected field/);
  submit(s, first);
  assert.equal(s.report().pending, 1);
  const lead = s.next();
  assert.ok('remaining' in lead);
  assert.deepEqual(lead.remaining.units.map(([id]) => id), [moduleId]);
  for (const value of ['No shared state.', 'Parameters are local.']) submit(s, { text: value + ' [a.js:1-3]' });
  submit(s, decision(s, { answers: true, finding: 'Another issue at the same site.' }));
  const report = s.report();
  assert.equal(report.complete, true);
  assert.equal(report.calls.length, 6);
  assert.equal(report.findings.length, 2);
  assert.deepEqual(report.sharedEvidence, [1, 2, 3].map(line => ({ path: 'a.js', line, findings: [0, 1] })));
});

test('brackets in a source path survive ordinary array examples in prose', async () => {
  const s = await openSession(null, { task, files: [{ path: '[id]/a.ts', text: source.text }] });
  for (const n of [1, 2]) submit(s, { text: 'For [0, ' + n + '] the sum is ' + n + '. [[id]/a.ts:1-3]' });
  submit(s, decision(s));
  assert.equal(s.report().complete, true);
});

test('a Python function can close with independent evidence for every inventoried unit', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.py', text: 'def total(a, b): return a + b' }] });
  assert.equal(s.report().coverage.function.required, 1);
  for (const text of ['total adds a and b', '1 and 2 give 3']) submit(s, { text: text + ' [a.py:1]' });
  submit(s, decision(s));
  assert.equal(s.report().missing.length, 0);
  assert.equal(s.report().complete, true);
});

test('offline transcript demonstrates the external adapter without sending private records', async () => {
  const fixture = new URL('../examples/coordinator.json', import.meta.url);
  const worker = new URL('../examples/coordinator-worker.mjs', import.meta.url);
  const input = readFileSync(fixture, 'utf8');
  const s = await openSession(null, JSON.parse(input));
  const result = await s.run(nodeWorker(worker));
  assert.equal(result.complete, true);
  assert.equal(result.leads.length, 1);
  assert.equal(result.findings.length, 1);
  const adapter = fileURLToPath(new URL('../src/coordinator/adapter.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [adapter], { input, encoding: 'utf8',
    env: { ...process.env, AUDIT_REVIEW_WORKER: fileURLToPath(worker), AUDIT_REVIEW_RUNS: '' } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    findings: result.findings, unresolved: [], usage: { inputTokens: 0, outputTokens: 0 },
  });
});
