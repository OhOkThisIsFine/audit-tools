import assert from 'node:assert/strict';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const task = 'Check the result of doubling a number.';
const file = { path: 'double.js', text: 'export const double = x => x + x;' };
const text = 'Input 2 => `x + x` returns 4. [double.js:1]';
const fact = { read: 0, check: 0, conclusion: 'Input 2 => result 4.' };

function compare(session) {
  const full = session.report();
  const summary = session.progress();
  for (const field of ['complete', 'scopeComplete', 'inventoryComplete', 'dependenciesReconciled',
    'pending', 'coverage', 'outstanding', 'questionsForUser']) {
    assert.deepEqual(summary[field], full[field], field);
  }
  for (const field of ['calls', 'parked', 'decisions', 'findings']) {
    assert.equal(summary[field], full[field].length, field);
  }
  assert.equal(summary.failed, full.calls.filter(call => call.dispatch.outcome === 'failed').length);
  const { provisionalDecisions, ...counts } = full.progress;
  assert.deepEqual(summary.progress, counts);
  return summary;
}

function submit(session, reply) {
  session.submit({ requestId: session.next().requestId, ...reply });
  return compare(session);
}

function cover(session, extra = {}, leads = []) {
  const { lines, checklist } = session.next();
  return submit(session, {
    facts: [{ ...fact, lines, slots: [[0, checklist.count - 1]], ...extra }], leads,
  });
}

test('progress stays isolated across reservations, user input, failures and a limited scope', async () => {
  const files = [file, { ...file, path: 'archive/double.js' }];
  const full = await openSession(null, { task, files });
  assert.equal(compare(full).progress.retiredPending, 1);
  const s = await openSession(null, { task, files, settings: { activeOnly: true, retiredPaths: ['archive'] } });
  s.claim(1);
  const initial = compare(s);
  initial.coverage.module.required = 0;
  initial.progress.activePending = 0;
  initial.outstanding.length = 0;
  compare(s);
  const asked = submit(s, { ask: 'Should this include floating point inputs?' });
  s.answer({ requestId: asked.questionsForUser[0].requestId, answer: 'Integers only.' });
  compare(s);
  assert.equal(submit(s, { error: 'Interrupted reader' }).failed, 1);
  submit(s, { text });
  submit(s, { text });
  const result = cover(s);
  assert.equal(result.scopeComplete, true);
  assert.equal(result.complete, false);
});

test('progress follows a parked lead, withdrawn evidence and a fresh comparison', async () => {
  const s = await openSession(null, { task, files: [file] });
  const local = { cases: ['What does double return for 2?'] };
  submit(s, { text, leads: [local] });
  submit(s, { text });
  cover(s, { resolves: [0], finding: 'A provisional observation.' }, [{ cases: ['What about zero?'] }]);
  const zero = { text: 'Zero => `double` returns zero. [double.js:1]', caseParagraphs: [0] };
  submit(s, zero);
  submit(s, { text: 'Open: No conclusion yet.', caseParagraphs: [0] });
  assert.equal(submit(s, { facts: [], leads: [] }).parked, 1);
  s.retry();
  compare(s);
  submit(s, zero);
  submit(s, zero);
  const reopened = submit(s, {
    facts: [{ ...fact, conclusion: 'Zero => result 0.', answers: true, impact: { reopen: [0] } }], leads: [],
  });
  assert.equal(reopened.findings, 0);
  assert.equal(reopened.coverage.module.checked, 0);
  assert.equal(reopened.progress.open, 1);
  submit(s, { text, caseParagraphs: [0] });
  submit(s, { text, caseParagraphs: [0] });
  submit(s, { facts: [{ ...fact, answers: true, impact: 'holds' }], leads: [] });
  submit(s, { text });
  submit(s, { text });
  assert.equal(cover(s).complete, true);
});

test('dependency progress changes when both readers trace the imported function', async () => {
  const caller = { path: 'caller.js', text: "import { double } from './double.js'; double(2);" };
  const s = await openSession(null, { task, files: [caller, file] });
  assert.equal(compare(s).dependenciesReconciled, false);
  for (const phase of ['read', 'check']) {
    assert.equal(s.next().phase, phase);
    submit(s, { need: [file.path] });
    submit(s, { text: 'Calling `double` with 2 => `x + x` gives 4. [caller.js:1] [double.js:1]' });
  }
  const after = cover(s);
  assert.equal(after.dependenciesReconciled, true);
  assert.equal(after.inventoryComplete, false);
});

test('supplemental units invalidate passive credit and count only once on rediscovery', async () => {
  const s = await openSession(null, { task, files: [{ path: 'double.custom', text: 'double x = x + x' }] });
  const reading = { text: 'Input 2 => `double` gives 4. [double.custom:1]' };
  const passive = { ...reading, structure: { kind: 'passive', basis: 'A sample rule', units: [] } };
  submit(s, passive);
  submit(s, passive);
  cover(s, { slots: [[1, 1]] });
  const units = [['function', 1, 1, 'double']];
  submit(s, { ...reading, extraUnits: units });
  const updated = submit(s, reading);
  assert.equal(updated.coverage.structure.checked, 0);
  assert.equal(updated.coverage.function.required, 1);
  cover(s);
  const source = { ...reading, structure: { kind: 'source', basis: 'Callable rule', units } };
  submit(s, source);
  submit(s, source);
  assert.equal(cover(s).complete, true);
});
