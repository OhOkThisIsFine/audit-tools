import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { ranges } from '../src/coordinator/evidence.mjs';
import { openSession } from '../src/coordinator/session.mjs';
import { nodeWorker } from '../src/coordinator/worker.mjs';

const task = 'Review totals for ordinary orders.';
const source = { path: 'a.js', text: 'export function total(a, b) {\r\n  return a + b;\r\n}\n' };
const account = 'For 1 and 2 => `a + b` returns 3. [a.js:1-3]';
const submit = (s, data) => s.submit({ requestId: s.next().requestId, ...data });

function decision(s, extra = {}, omit = []) {
  const { lines, checklist } = s.next();
  const slots = ranges(expandChecklist(checklist).map(([slot]) => slot).filter(slot => !omit.includes(slot)));
  return {
    facts: [{ read: 0, check: 0, lines, slots,
      conclusion: 'Adding the two quantities => their sum is returned directly.', ...extra }],
    leads: [],
  };
}

async function pair() {
  const session = await openSession(null, { task, files: [source] });
  submit(session, { text: account });
  submit(session, { text: 'Calling `total` with [1, 2] => the caller gets 3. [a.js:1-3]' });
  return session;
}

test('citations must belong to each reading, including independently requested files', async () => {
  const s = await openSession(null, { task, files: [source, { path: 'b.js', text: 'export const b = 2;' }] });
  const extra = 'Reading the exported `b` => the caller gets two. [b.js:1]';
  assert.throws(() => submit(s, { text: extra }), /outside/);
  assert.throws(() => submit(s, { text: '[a.js:1-3]' }), /without analysis/);
  assert.throws(() => submit(s, { need: ['ghost.js'] }), /source paths/);
  submit(s, { need: ['b.js'] });
  assert.equal(s.next().files.length, 2);
  assert.throws(() => submit(s, { need: ['b.js'] }), /source paths/);
  submit(s, { text: extra });
  assert.deepEqual(s.next().files, [{ index: 0, path: source.path, lines: 3, spans: [[1, 3, source.text]] }]);
  assert.throws(() => submit(s, { text: extra }), /outside/);
  submit(s, { text: account });
  assert.throws(() => submit(s, decision(s)), /No common/);
  assert.equal(s.report().coverage.line.checked, 0);
});

test('an empty assurance, a citation or a declaration alone cannot fill a body', async () => {
  const s = await openSession(null, { task, files: [source] });
  assert.throws(() => submit(s, { text: 'Looks fine.' }), /paragraph 0/i);
  const another = await openSession(null, { task, files: [source] });
  submit(another, { text: 'The `total` declaration => callers may pass two arguments. [a.js:1]' });
  submit(another, { text: account });
  const request = another.next();
  assert.ok('checklist' in request);
  const body = expandChecklist(request.checklist).findIndex(([, kind]) => kind === 'function');
  assert.ok(body >= 0);
  assert.throws(() => submit(another, decision(another, { lines: [], slots: [[body, body]] })), /Unit outside/);
  assert.throws(() => submit(another, decision(another)), /Line outside/);
});

test('slot ranges are packet-local, inclusive and disjoint, and invalid selections grant no partial credit', async () => {
  const s = await pair();
  const packet = s.next();
  assert.ok('checklist' in packet);
  const count = packet.checklist.count;
  assert.ok(count > 2);
  for (const slots of [
    [[0]], [[0, 1, 2]], [[-1, 0]], [[0, count]], [[0, 1.5]], [[1, 0]],
    [[0, 1], [1, 2]], [[2, 2], [0, 0]], [[0, 0], [0, 0]],
  ]) {
    assert.throws(() => submit(s, decision(s, { slots })), /packet slots/);
  }
  assert.throws(() => submit(s, decision(s, { ids: ['u0'] })), /Unexpected field/);
  assert.deepEqual(s.next(), packet);
  assert.equal(s.report().coverage.line.checked, 0);
  assert.equal(s.report().coverage.module.checked, 0);
  submit(s, decision(s, { slots: [[0, count - 1]] }));
  assert.equal(s.report().complete, true);
});

test('both accounts need a calculation grounded in the shared lines, even for a finding without slots', async () => {
  const file = { path: 'add.js', text: 'const plus = (a, b) =>\n  a + b;' };
  const good = 'With 1 and 2 => `a + b` returns 3. [add.js:2]';
  const wider = 'Calling `plus` => the result is 3. [add.js:1-2]';
  for (const [read, check] of [[good, wider], [wider, good]]) {
    const s = await openSession(null, { task, files: [file] });
    submit(s, { text: read });
    submit(s, { text: check });
    const packet = s.next();
    assert.throws(() => submit(s, decision(s, { lines: [[2, 2]], slots: [] })), /source term/);
    assert.throws(() => submit(s, decision(s, { lines: [], slots: [], finding: 'Unsupported claim.' })), /source term/);
    assert.deepEqual(s.next(), packet);
    assert.deepEqual(s.report().findings, []);
  }
});

test('generic judgments cannot turn two valid calculations into checked work', async () => {
  const s = await pair();
  for (const conclusion of ['Checked.', 'Checked `x => x`.', 'For two inputs =>']) {
    assert.throws(() => submit(s, decision(s, { conclusion })), /case => effect/);
  }
  assert.equal(s.report().coverage.function.checked, 0);
  submit(s, decision(s, { conclusion: 'For 1 and 2 → the caller receives 3.' }));
  assert.equal(s.report().complete, true);
});

test('a missing operand remains open despite complete lines, function and module', async () => {
  const file = { ...source, text: source.text + '// End of module.\n' };
  const s = await openSession(null, { task, files: [file] });
  const full = 'Inputs 1 and 2 => `a + b` returns 3. The trailing comment has no effect. [a.js:1-4]';
  submit(s, { text: full });
  submit(s, { text: 'Calling `total` with 1 and 2 => 3, independent of the comment. [a.js:1-4]' });
  const request = s.next();
  assert.ok('checklist' in request);
  const units = expandChecklist(request.checklist);
  assert.deepEqual(units.map(([slot]) => slot), units.map((_, position) => position));
  const [slot, kind, label] = units.find(([, , name]) => name.startsWith('BinaryExpression'));
  const omitted = s.report().missing.find(u => u.label === label);
  submit(s, decision(s, {}, [slot]));
  const { coverage, missing, complete } = s.report();
  assert.equal(complete, false);
  assert.equal(coverage.line.checked, 4);
  assert.equal(coverage.function.checked, 1);
  assert.equal(coverage.module.checked, 1);
  assert.deepEqual(missing, [omitted]);
  const residual = s.next();
  assert.ok('remaining' in residual);
  assert.deepEqual(expandChecklist(residual.remaining.checklist), [[0, kind, label]]);
  assert.deepEqual(s.next().excerpts, [{ ...source, start: 1, end: 3 }]);
  assert.deepEqual(s.next().files, []);
  assert.throws(() => submit(s, { text: full }), /outside/);
  submit(s, { need: ['a.js'] });
  assert.deepEqual(s.next().files, [{ index: 0, path: file.path, lines: 4, spans: [[1, 4, file.text]] }]);
  submit(s, { text: full });
  assert.throws(() => submit(s, { text: full }), /outside/);
  assert.deepEqual(s.source(s.next().requestId, ['a.js']), [file]);
  submit(s, { text: 'For 1 and 2 => `a + b` evaluates to 3. [a.js:2]' });
  const call = s.report().calls.at(-1);
  assert.deepEqual(call.excerpts, [{ path: 'a.js', start: 1, end: 3 }]);
  assert.deepEqual(call.dispatch.ranges, [{ path: 'a.js', start: 1, end: 4 }]);
  assert.throws(() => submit(s, decision(s, { slots: [[slot, slot]] })), /packet slots/);
  submit(s, decision(s));
  assert.equal(s.report().complete, true);
});

test('an extra focus line extends the original excerpt without delivering the entire file', async () => {
  const file = { ...source, text: source.text + '// additional\n// unrelated\n' };
  const s = await openSession(null, { task, files: [file] });
  const full = account.replace('1-3', '1-5');
  submit(s, { text: full });
  submit(s, { text: full });
  const p = s.next();
  assert.ok('checklist' in p);
  const [slot] = expandChecklist(p.checklist).find(([, , label]) => label.startsWith('BinaryExpression'));
  submit(s, decision(s, {}, [slot]));
  s.source(s.next().requestId, [{ path: file.path, start: 4, end: 4 }]);
  submit(s, { text: account.replace('1-3', '1-4') });
  assert.throws(() => submit(s, { text: account.replace('1-3', '1-4') }), /outside/);
  submit(s, { text: account });
  const judge = s.next();
  assert.deepEqual(judge.excerpts, []);
  assert.deepEqual(judge.files[0].spans, [[1, 4, source.text + '// additional\n']]);
  assert.deepEqual(s.source(judge.requestId, [file.path]), [file]);
  submit(s, decision(s));
  assert.equal(s.report().complete, true);
});

test('reviewers can raise a lead once each and a later checked answer closes both origins', async () => {
  const s = await openSession(null, { task, files: [source] });
  const leads = [{ cases: ['What happens with zero items?'] }];
  submit(s, { text: account, leads });
  assert.equal(s.next().question, '');
  submit(s, { text: account, leads });
  submit(s, decision(s));
  assert.equal(s.report().missing.length, 0);
  assert.equal(s.report().complete, false);
  assert.equal(s.next().question, leads[0].cases[0]);
  submit(s, { caseParagraphs: [0], text: 'With 0 and 0 => `a + b` gives 0. [a.js:1-3]' });
  submit(s, { caseParagraphs: [0], text: 'Adding two zeros in `a + b` => 0 by the additive identity. [a.js:2]' });
  submit(s, decision(s)); // No answer to the specific question credited yet.
  assert.equal(s.next(), null);
  assert.equal(s.report().parked.length, 1);
  assert.equal(s.report().complete, false);
  s.retry();
  submit(s, { caseParagraphs: [0], text: 'Both zero => `a + b` gives zero. [a.js:2]' });
  submit(s, { caseParagraphs: [0], text: 'For two zero inputs => `return a + b` yields 0. [a.js:2]' });
  submit(s, decision(s, { answers: true, impact: 'holds', conclusion: 'Both inputs zero => the sum remains zero.' }));
  const result = s.report();
  assert.equal(result.complete, true);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].origins.length, 2);
  assert.equal(result.leads[0].answer, result.decisions.at(-1).requestId);
});

test('a one-sided observation cannot disappear in comparison', async () => {
  const s = await openSession(null, { task, files: [source] });
  submit(s, { text: account + '\n\nOpen: Does the result have the required units? [a.js:2]' });
  submit(s, { text: account });
  assert.throws(() => submit(s, decision(s)), /Unaccounted read/);
  const reply = decision(s);
  reply.leads.push({ cases: ['Which units does the caller require?'], read: 1 });
  submit(s, reply);
  assert.match(s.next().question, /units/);
  assert.equal(s.report().complete, false);
});

test('a fresh lead can cover the missing module but each decision remains explicit', async () => {
  const s = await pair();
  const request = s.next();
  assert.ok('checklist' in request);
  const [moduleSlot, kind, label] = expandChecklist(request.checklist).find(([, type]) => type === 'module');
  const first = decision(s, { finding: 'A first independent issue.' }, [moduleSlot]);
  first.leads.push({ cases: ['Can a preceding call change this result?'] });
  assert.throws(() => submit(s, { ...first, unresolved: ['unknown'] }), /Unexpected field/);
  submit(s, first);
  assert.equal(s.report().pending, 1);
  const lead = s.next();
  assert.ok('remaining' in lead);
  assert.deepEqual(expandChecklist(lead.remaining.checklist), [[0, kind, label]]);
  submit(s, { caseParagraphs: [0], text: 'Each call binds local parameters => `a + b` uses only this call’s inputs. [a.js:1-3]' });
  submit(s, { caseParagraphs: [0], text: 'No shared state in `total` => preceding calls cannot change the sum. [a.js:1-3]' });
  submit(s, decision(s, { answers: true, impact: 'holds', finding: 'Another issue at the same site.',
    conclusion: 'Only the current arguments are read => prior calls cannot change the result.' }));
  const report = s.report();
  assert.equal(report.complete, true);
  assert.equal(report.calls.length, 6);
  assert.equal(report.findings.length, 2);
  assert.deepEqual(report.sharedEvidence, [1, 2, 3].map(line => ({ path: 'a.js', line, findings: [0, 1] })));
});

test('brackets in a source path survive ordinary array examples in prose', async () => {
  const s = await openSession(null, { task, files: [{ path: '[id]/a.ts', text: source.text }] });
  for (const n of [1, 2]) submit(s, { text: 'For [0, ' + n + '] => `a + b` gives ' + n + '. [[id]/a.ts:1-3]' });
  submit(s, decision(s));
  assert.equal(s.report().complete, true);
});

test('a Python function can close with independent evidence for every inventoried unit', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.py', text: 'def total(a, b): return a + b' }] });
  assert.equal(s.report().coverage.function.required, 1);
  submit(s, { text: 'Calling `total` => the sum of a and b. [a.py:1]' });
  submit(s, { text: 'For 1 and 2 => `a + b` returns 3. [a.py:1]' });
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
  assert.equal(result.calls.length, 6);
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
