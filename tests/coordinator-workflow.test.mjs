import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { openSession } from '../src/coordinator/session.mjs';
import { ranges } from '../src/coordinator/evidence.mjs';

const task = 'Check the visible result of each operation.';
const files = [{ path: 'rule.py', text: 'def next_id(n):\n    return n + 1\n' }];
const observation = 'At `n` = 1 => next_id returns 2. [rule.py:1-2]';
const conclusion = 'For 1 => the increment yields 2.';
const submit = (s, data) => s.submit({ requestId: s.next().requestId, ...data });
const read = (s, text = observation) => submit(s, { text, ...(s.next().question ? { caseParagraphs: [0] } : {}) });
const pair = s => {
  read(s);
  read(s, 'Adding one via `n + 1` => the next value after 1 is 2. [rule.py:1-2]');
};
function accept(s, extra = {}, leads = []) {
  const p = s.next();
  assert.ok('checklist' in p && p.phase === 'assess');
  const slots = ranges(expandChecklist(p.checklist).map(([n]) => n));
  submit(s, { facts: [{ read: 0, check: 0, lines: p.lines, slots, conclusion, ...extra }], leads });
}

test('an independently discovered connection stays open until both accounts trace the use and target', async () => {
  const s = await openSession(null, { task, files: [
    { path: 'caller.py', text: 'from rule import next_id\nresult = next_id(1)' }, ...files,
  ] });
  const local = 'Calling `next_id` => its result becomes result. [caller.py:1-2]';
  const initial = s.next();
  assert.ok('connections' in initial);
  assert.deepEqual(initial.connections, [[1, 'rule.py']]);
  read(s, local);
  read(s, local);
  const p = s.next();
  assert.ok('checklist' in p);
  const units = expandChecklist(p.checklist);
  const interaction = units.find(([, kind]) => kind === 'interaction')[0];
  assert.throws(() => accept(s), /both paths/);
  accept(s, { slots: ranges(units.map(([n]) => n).filter(n => n !== interaction)) });
  const dependency = s.next();
  assert.ok('consumers' in dependency);
  assert.deepEqual(dependency.consumers, [['caller.py', 1]]);
  pair(s);
  accept(s);
  const pending = s.report();
  assert.equal(pending.coverage.line.checked, 4);
  assert.deepEqual(pending.coverage.interaction, { checked: 0, required: 1 });
  assert.equal(pending.dependenciesReconciled, false);
  assert.deepEqual(s.next().files.map(f => f.path), ['caller.py', 'rule.py']);
  for (const x of ['next_id', 'n + 1']) {
    read(s, 'The `next_id` caller supplies 1 to `' + x + '` => result is 2. [caller.py:1-2] [rule.py:1-2]');
  }
  accept(s);
  assert.equal(s.report().complete, true);
  assert.equal(s.report().coverage.interaction.checked, 1);
});

test('selection accounting is automatic and a contiguous block costs one pair', async () => {
  const s = await openSession(null, { task, files });
  read(s);
  read(s);
  accept(s);
  const { responseBytes, decisions, metering } = s.report();
  const facts = decisions[0].facts;
  assert.equal(facts[0].slots.length, 1);
  assert.equal(responseBytes.readers, Buffer.byteLength(observation) * 2);
  assert.equal(responseBytes.assessments, Buffer.byteLength(JSON.stringify(facts)));
  assert.equal(responseBytes.selections, Buffer.byteLength(JSON.stringify(facts[0])) -
    Buffer.byteLength(JSON.stringify({ conclusion })));
  assert.equal(metering.missing.outputTokens, 3);
});

test('a child answer returns to the parent assessor, then changed premises revoke just their own credit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'followup '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  let s = await openSession(dir, { task, files });
  pair(s);
  const p = s.next();
  assert.ok('checklist' in p);
  const lead = { cases: ['What is the effect of a subsequent call?'] };
  const child = { cases: ['Does the calculation retain state?'] };
  submit(s, { facts: [
    { read: 0, check: 0, conclusion, lines: p.lines, slots: [[1, p.checklist.count - 1]] },
    { read: 0, check: 0, conclusion: 'A later call => it might reuse the result.', slots: [[0, 0]],
      finding: 'Prior input affects subsequent calls.' },
  ], leads: [lead] });
  assert.equal(s.report().inventoryComplete, true);
  assert.equal(s.report().dependenciesReconciled, false);
  assert.equal(s.report().complete, false);
  assert.ok(!('premises' in s.next()));
  pair(s);
  assert.throws(() => accept(s, { answers: true }), /object|impact/);
  assert.throws(() => accept(s, { answers: true, impact: 'holds' }, [child]), /subquestions/);
  accept(s, {}, [child]);
  assert.equal(s.next().question, child.cases[0]);
  pair(s);
  const rule = 'Each call computes from its parameter => no prior state is read.';
  accept(s, { answers: true, impact: 'holds', conclusion: rule });
  assert.equal(s.next().question, lead.cases[0]);
  assert.ok(!JSON.stringify(s.next()).includes(rule));
  read(s);
  assert.ok(!JSON.stringify(s.next()).includes(rule));
  read(s);
  const comparison = s.next();
  assert.ok('children' in comparison && 'premises' in comparison);
  assert.deepEqual(comparison.children, [{ question: child.cases[0], conclusion: rule }]);
  assert.equal(comparison.premises.length, 2);
  assert.deepEqual((await openSession(dir)).next(), comparison);
  assert.throws(() => accept(s, { answers: true, impact: { reopen: [2] } }), /premises/);
  accept(s, { answers: true, impact: { reopen: [1] }, conclusion: 'Same argument => same result on a later call.' });
  const changed = s.report();
  assert.equal(changed.complete, false);
  assert.deepEqual(changed.missing.map(x => x.kind), ['module']);
  assert.equal(changed.findings.length, 0);
  assert.equal(changed.decisions[0].facts[1].finding, 'Prior input affects subsequent calls.');
  assert.deepEqual(changed.reopened[0].facts, [1]);
  assert.equal(changed.coverage.function.checked, 1);
  s = await openSession(dir);
  assert.deepEqual(s.report(), changed);
  pair(s);
  accept(s, { conclusion: 'No stored state => each call computes from its own input.' });
  assert.equal(s.report().complete, true);
  assert.deepEqual((await openSession(dir)).report(), s.report());
});

test('an unchanged residual leaves a combined job for a dedicated pass with enclosing context', async () => {
  const s = await openSession(null, { task, files });
  pair(s);
  const p = s.next();
  assert.ok('checklist' in p);
  const last = p.checklist.count - 1;
  accept(s, { slots: [[0, last - 1]] }, [
    { cases: ['How is zero incremented?'], group: 'zero' },
    { cases: ['What happens to negative inputs?'], group: 'negative' },
  ]);
  assert.ok('remaining' in s.next());
  pair(s);
  accept(s, { slots: [], answers: true, impact: 'holds' });
  assert.ok(!('remaining' in s.next()));
  pair(s);
  accept(s, { answers: true, impact: 'holds' });
  const retry = s.next();
  assert.ok('remaining' in retry);
  assert.equal(retry.question, '');
  assert.deepEqual(expandChecklist(retry.remaining.checklist), [[0, ...expandChecklist(p.checklist).at(-1).slice(1)]]);
  assert.deepEqual(retry.excerpts, [{ ...files[0], start: 1, end: 2 }]);
  pair(s);
  accept(s);
  assert.equal(s.report().complete, true);
});

test('repeat questions reuse answered children and rechecks wait for all affected siblings', async () => {
  const s = await openSession(null, { task, files });
  pair(s);
  const child = { cases: ['Is the input changed?'] };
  accept(s, {}, [
    { cases: ['Can a later call differ?'], group: 'later result' },
    { cases: ['What persists between calls?'], group: 'persistent state' },
  ]);
  pair(s);
  const changed = { answers: true, impact: { reopen: [0] }, conclusion: 'Each call => a new value.' };
  accept(s, changed);
  assert.equal(s.report().coverage.line.checked, 0);
  pair(s);
  accept(s, {}, [child]);
  assert.equal(s.next().question, child.cases[0]);
  pair(s);
  accept(s, { answers: true, impact: 'holds' });
  submit(s, { text: observation, caseParagraphs: [0], leads: [child] });
  read(s);
  accept(s, { ...changed, conclusion: 'The input is untouched => subsequent calls see the same value.' });
  assert.equal(s.report().leads.length, 3);
  assert.ok(!('reconsider' in s.next()));
  pair(s);
  const check = s.next();
  assert.ok('reconsider' in check);
  assert.equal(check.reconsider.length, 2);
  accept(s);
  assert.equal(s.report().complete, true);
});

test('a blank target citation cannot explain the behavior of a nonblank dependency', async () => {
  const s = await openSession(null, { task, files: [
    { path: 'main.js', text: 'import value from "./value.js";' },
    { path: 'value.js', text: '\nexport default 5;' },
  ] });
  for (const role of ['read', 'check']) {
    assert.equal(s.next().phase, role);
    submit(s, { need: ['value.js'] });
    read(s, 'Import `value` => it resolves to 5. [main.js:1] [value.js:1]');
  }
  assert.throws(() => accept(s), /source term for value.js/);
  assert.equal(s.report().coverage.interaction.checked, 0);
});

test('the same illustrative input with incompatible scalar answers needs investigation', async () => {
  const s = await openSession(null, { task, files });
  for (const answer of [2, 3]) read(s, 'For `next_id` at 1 => ' + answer + ' [rule.py:1-2]');
  assert.throws(() => accept(s), /Conflicting observed results/);
  submit(s, { facts: [], leads: [{ read: 0, check: 0, cases: ['What does next_id return on 1?'] }] });
  assert.equal(s.report().complete, false);
  pair(s);
  accept(s, { answers: true, impact: 'holds' });
  assert.equal(s.report().complete, true);
});

test('a new executable body reopens a previously passive inventory even outside the structure pass', async () => {
  const file = { path: 'rules.custom', text: 'double x = x + x' };
  const s = await openSession(null, { task, files: [file] });
  const passive = { kind: 'passive', basis: 'A heading', units: [] };
  const text = 'Rule `double` => two copies of x. [rules.custom:1]';
  for (const role of ['read', 'check']) {
    assert.equal(s.next().phase, role);
    submit(s, { text, structure: passive });
  }
  accept(s, { slots: [[1, 1]], conclusion: 'Heading => passive text.' });
  const units = [['function', 1, 1, 'double']];
  submit(s, { text, extraUnits: units });
  read(s, text);
  accept(s, { conclusion: 'Executing the rule => twice x.' });
  assert.equal(s.report().coverage.structure.checked, 0);
  assert.equal(s.report().complete, false);
  const next = s.next();
  assert.ok('structureRequired' in next && next.structureRequired);
  for (const role of ['read', 'check']) {
    assert.equal(s.next().phase, role);
    submit(s, { text, structure: { kind: 'source', basis: 'A doubling rule', units } });
  }
  accept(s, { conclusion: 'One executable expression => multiplication by two.' });
  assert.equal(s.report().complete, true);
});
