import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const source = { path: 'step.py', text: 'def step(x): return x + 1' };
const input = { task: 'Check how the increment behaves.', files: [source] };
const one = 'For `step` at 1 => 2 [step.py:1]';
const zero = 'For `step` at 0 => 1 [step.py:1]';
const negative = 'For `step` at -1 => 0 [step.py:1]';
const fact = { read: 0, check: 0, conclusion: 'For `step` at 1 => 2' };
const cases = ['What does zero return?', 'What does a negative input return?'];
const repeat = { match: 0, facts: [0], reason: 'The same input 1 => the same increment to 2.' };
const submit = (s, reply) => s.submit({ requestId: s.next().requestId, ...reply });
function pair(s, read, check = read) {
  submit(s, read);
  submit(s, check);
}
const slots = s => [[0, s.next().checklist.count - 1]];

test('only the assessor can account for a repeated observation and a distinct case still needs its own check', async t => {
  const root = mkdtempSync(join(tmpdir(), 'settled-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  let s = await openSession(dir, input);
  pair(s, { text: one });
  const decision = s.next().requestId;
  submit(s, { facts: [{ ...fact, lines: [[1, 1]] }], leads: [] });
  pair(s, { text: zero });
  submit(s, { facts: [{ ...fact, conclusion: 'Zero => one.', slots: slots(s) }], leads: [{ cases }] });
  const before = s.report();
  for (const phase of ['read', 'check']) {
    const p = s.next();
    assert.equal(p.phase, phase);
    assert.ok(!('previous' in p));
    assert.ok(!JSON.stringify(p).includes(decision));
    submit(s, { text: phase === 'read' ? zero + '\n\n' + one : zero, caseParagraphs: [0, null] });
  }
  const [packet] = s.claim(1).requests;
  assert.deepEqual(packet.previous, [{ read: 1, facts: [[0, fact.conclusion]] }]);
  s = await openSession(dir);
  assert.deepEqual(s.next(), packet);
  const facts = [{ ...fact, conclusion: 'Zero => one.', answers: 0, impact: 'holds' }];
  assert.throws(() => submit(s, { facts, leads: [] }), /Unaccounted read paragraph 1/);
  for (const [overrides, problem] of [
    [{ match: 1 }, /Unknown repeat match/], [{ facts: [1] }, /previous fact/],
    [{ reason: '' }, /case => effect/], [{ reason: 'For `step` at 1 => 3' }, /Conflicting repeat/],
    [{ reason: 'For `step` at 99 => -100' }, /Conflicting repeat/],
  ]) {
    assert.throws(() => submit(s, { facts, leads: [], repeats: [{ ...repeat, ...overrides }] }), problem);
  }
  assert.throws(() => submit(s, { facts, leads: [], repeats: [repeat, repeat] }), /unused extra paragraph/);
  const child = { cases: ['Does the increment wrap?'], read: 1, forQuestion: 1 };
  assert.throws(() => submit(s, { facts, repeats: [repeat], leads: [child] }), /unused extra paragraph/);
  assert.deepEqual(s.next(), packet);
  submit(s, { facts, leads: [], repeats: [repeat] });
  const report = s.report();
  assert.deepEqual(report.decisions.at(-1).repeats, [{ read: 1, decision, facts: [0], reason: repeat.reason }]);
  assert.deepEqual(report.credit, before.credit);
  assert.deepEqual(report.findings, before.findings);
  assert.equal(report.progress.open, 1);
  assert.equal(report.leads[1].answer, '');
  assert.equal(report.parked.length, 1);
  assert.equal(report.complete, false);
  assert.equal(report.calls.length, 9);
  s = await openSession(dir);
  assert.deepEqual(s.report(), report);
  s.retry();
  assert.deepEqual(s.next().cases, [cases[1]]);
  pair(s, { text: negative, caseParagraphs: [0] });
  submit(s, { facts: [{ ...fact, conclusion: 'Negative one => zero.', answers: true, impact: 'holds' }], leads: [] });
  assert.equal(s.report().complete, true);
});

test('a residual comparison must select settled facts covering every cited line and cannot reuse a credited paragraph', async () => {
  const s = await openSession(null, { task: 'Check constants.', files: [{ path: 'values.py', text: 'a = 1\nb = 2' }] });
  const text = 'Load => `a` is 1. [values.py:1]\n\nLoad => `b` is 2. [values.py:2]';
  pair(s, { text });
  submit(s, { facts: [
    { read: 0, check: 0, conclusion: 'Load => a is 1.', lines: [[1, 1]] },
    { read: 1, check: 1, conclusion: 'Load => b is 2.', lines: [[2, 2]] },
    { read: 0, check: 0, conclusion: 'Unselected bookkeeping.' },
  ], leads: [] });
  const both = 'Load => `a` and `b` are set to 1 and 2. [values.py:1-2]';
  pair(s, { text: both }, { text: both + '\n\n' + both });
  const { previous } = s.next();
  const match = previous.findIndex(entry => entry.check === 1);
  assert.deepEqual(previous[match].facts, [[0, 'Load => a is 1.'], [1, 'Load => b is 2.']]);
  const facts = [{ read: 0, check: 0, conclusion: 'Load => both constants are defined.', slots: slots(s) }];
  const link = { match, facts: [0, 1], reason: 'Same module load => the same two values.' };
  for (const selection of [[0], [1]]) {
    assert.throws(() => submit(s, { facts, leads: [], repeats: [{ ...link, facts: selection }] }), /every cited line/);
  }
  const used = previous.findIndex(entry => entry.read === 0);
  assert.ok(used >= 0);
  assert.throws(() => submit(s, { facts, leads: [], repeats: [link, { ...link, match: used }] }), /unused extra paragraph/);
  submit(s, { facts, leads: [], repeats: [link] });
  assert.equal(s.report().complete, true);
});

test('an explicit scalar contradiction and an Open observation cannot be dismissed as repeats', async () => {
  const s = await openSession(null, input);
  pair(s, { text: one });
  submit(s, { facts: [{ ...fact, lines: [[1, 1]] }], leads: [] });
  pair(s, { text: one.replace('=> 2', '=> 3') }, { text: 'Open: Does ' + one + ' hold?' });
  assert.ok(!('previous' in s.next()));
  assert.throws(() => submit(s, { facts: [], leads: [] }), /Unaccounted check paragraph 0/);
  assert.throws(() => submit(s, { facts: [], leads: [], repeats: [repeat] }), /Unknown repeat match/);
  assert.equal(s.report().complete, false);
});

test('a prior pair giving explicit results for different inputs cannot support a repeat', async () => {
  const s = await openSession(null, input);
  pair(s, { text: one }, { text: zero });
  submit(s, { facts: [{ ...fact, lines: [[1, 1]] }], leads: [] });
  pair(s, { text: one });
  assert.ok(!s.next().previous);
});

test('a different literal input, a new source or private clarification prevents a match', async () => {
  const s = await openSession(null, input);
  pair(s, { text: one });
  submit(s, { facts: [{ ...fact, lines: [[1, 1]] }], leads: [] });
  const changed = one.replace('at 1', 'at 2');
  assert.throws(() => submit(s, { text: one, repeats: [repeat] }), /Unexpected field/);
  pair(s, { text: changed + '\n\n' + one }, { text: zero });
  assert.deepEqual(s.next().previous, [{ read: 1, facts: [[0, fact.conclusion]] }]);
  const { requestId } = s.next();
  submit(s, { ask: 'Does the input include negative values?' });
  s.answer({ requestId, answer: 'Only nonnegative values.' });
  assert.ok(!s.next().previous);
  assert.throws(() => submit(s, { facts: [], leads: [], repeats: [repeat] }), /Unexpected field/);

  const t = await openSession(null, { ...input, files: [source, { path: 'use.py', text: 'other = 2' }] });
  pair(t, { text: one });
  submit(t, { facts: [{ ...fact, lines: [[1, 1]] }], leads: [] });
  pair(t, { text: 'Load => `other` is 2 [use.py:1]' });
  submit(t, { facts: [{ ...fact, conclusion: 'Load => other is 2.', lines: [[1, 1]], slots: slots(t) }], leads: [] });
  submit(t, { need: ['use.py'] });
  pair(t, { text: one + ' Compare `other` [use.py:1].' }, { text: zero });
  assert.ok(!t.next().previous, 'Two unrelated decisions cannot jointly establish a cross-file effect');
});

test('two single-file facts in the same decision do not prove a cross-file observation', async () => {
  const other = { path: 'use.py', text: 'value = 1' };
  const local = 'Load => `value` is 1 [use.py:1]';
  const combined = 'Calling `step` with `value` => returns two. [step.py:1] [use.py:1]';
  const s = await openSession(null, { ...input, files: [source, other] });
  for (const p of s.claim(2).requests) {
    s.source(p.requestId, [other.path]);
    s.submit({ requestId: p.requestId, text: one + '\n\n' + local });
  }
  submit(s, { facts: [
    { ...fact, lines: [[1, 1]] },
    { read: 1, check: 1, conclusion: 'Load => value is 1.', finding: 'The default is 1.' },
  ], leads: [] });
  pair(s, { text: local });
  submit(s, { facts: [{ ...fact, conclusion: 'Load => value is 1.', lines: [[1, 1]], slots: slots(s) }], leads: [] });
  submit(s, { need: [other.path] });
  pair(s, { text: combined }, { text: zero });
  assert.ok(!s.next().previous);
});

test('a v16 reservation omits repeat matches and keeps its original evidence rules', async t => {
  const root = mkdtempSync(join(tmpdir(), 'before-repeats-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  await openSession(dir, input);
  const path = join(dir, 'snapshot.json');
  const { frozen } = JSON.parse(readFileSync(path, 'utf8'));
  frozen.version = 16;
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  writeFileSync(path, JSON.stringify({ frozen, hash }));
  const s = await openSession(dir);
  pair(s, { text: one });
  submit(s, { facts: [{ ...fact, lines: [[1, 1]] }], leads: [] });
  pair(s, { text: one });
  const [packet] = s.claim(1).requests;
  assert.ok(!packet.previous);
  assert.doesNotMatch(packet.instructions, /repeats:/);
  const restored = await openSession(dir);
  assert.deepEqual(restored.next(), packet);
  assert.throws(() => submit(restored, { facts: [], leads: [], repeats: [repeat] }), /Unexpected field/);
});

test('only a settled answer survives as a candidate after credit and a separate finding are withdrawn', async () => {
  const other = { path: 'use.py', text: 'value = 1' };
  const s = await openSession(null, { ...input, files: [source, other] });
  pair(s, { text: one });
  submit(s, { facts: [
    { ...fact, lines: [[1, 1]], slots: slots(s) }, { ...fact, finding: 'Returns two on input one.' },
  ], leads: [{ cases: [cases[0]] }] });
  pair(s, { text: 'Load => `value` is 1. [use.py:1]' });
  submit(s, { facts: [{ ...fact, conclusion: 'Load => value is 1.', lines: [[1, 1]], slots: slots(s) }],
    leads: [{ cases: [cases[1]], paths: [source.path] }] });
  pair(s, { text: zero + '\n\n' + one, caseParagraphs: [0] });
  assert.ok(!('previous' in s.next()));
  submit(s, { facts: [
    { ...fact, conclusion: 'Zero => one.', answers: true, impact: { reopen: [0, 1] } },
    { read: 1, check: 1, conclusion: 'Unselected bookkeeping.' },
  ], leads: [] });
  assert.deepEqual(s.report().reopened[0].facts, [0, 1]);
  assert.deepEqual(s.next().cases, [cases[1]]);
  pair(s, { text: negative + '\n\n' + zero, caseParagraphs: [0] }, { text: negative, caseParagraphs: [0] });
  assert.deepEqual(s.next().previous, [{ read: 1, facts: [[0, 'Zero => one.']] }]);
});
