import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const source = { path: 'step.py', text: 'def step(x): return x + 1' };
const input = { task: 'Compare the increments.', files: [source] };
const text = 'Input 1 => `x + 1` gives 2. [step.py:1]';
const offset = 'Input -1 => `step` gives exactly 0. [step.py:1]';
const fact = { read: 0, check: 0, conclusion: 'Input 1 => output 2.' };
const question = 'What does a negative input of -1 produce?';
const submit = (s, reply) => s.submit({ requestId: s.next().requestId, ...reply });
const assess = (s, facts, leads = []) => submit(s, { facts, leads });
function cover(s) {
  const { lines, checklist } = s.next();
  return { ...fact, lines, slots: [[0, checklist.count - 1]] };
}
function pair(s, leads = []) {
  const request = s.next();
  const reply = { text, leads, ...('cases' in request ? { caseParagraphs: request.cases.map((_, i) => i ? null : 0) } : {}) };
  submit(s, reply);
  submit(s, reply);
}

test('existing paired evidence resolves specific raised questions and retains every origin', async () => {
  const s = await openSession(null, input);
  const q = 'What happens for input 1?';
  pair(s, [{ cases: [q] }]);
  const p = s.next();
  assert.ok('raised' in p && 'raisedPaths' in p);
  assert.deepEqual(p.raised, [q, q]);
  assert.deepEqual(p.raisedPaths, [['step.py'], ['step.py']]);
  for (const resolves of [[0], [1, 1], [2], [-1], ['0']]) {
    assert.throws(() => assess(s, [{ ...cover(s), resolves }]), /identical origins|raised question/);
  }
  assert.throws(() => assess(s, [{ ...fact, resolves: [0, 1], conclusion: 'Fine.' }]), /case => effect/);
  assert.deepEqual(s.next(), p);
  assess(s, [{ ...cover(s), resolves: [0, 1] }]);
  const result = s.report();
  assert.equal(result.complete, true);
  assert.equal(result.calls.length, 3);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].origins.length, 2);
  assert.equal(result.leads[0].answerFact, 0);
  assert.equal(result.leads[0].answer, result.decisions[0].requestId);
});

test('a local answer needs overlapping line evidence and source terms on every named path', async () => {
  const s = await openSession(null, { ...input, files: [source, { path: 'terms', text: 'other\nshared' }] });
  const paths = ['step.py', 'terms'];
  for (const role of ['read', 'check']) {
    submit(s, { need: ['terms'] });
    const reference = role === 'read' ? '`other` [terms:1-2]' : '`shared` [terms:2]';
    submit(s, { text: text + '\n\n' + text + ' Also see ' + reference, leads: role === 'read' ? [{ cases: [question], paths }] : [] });
  }
  assert.throws(() => assess(s, [{ ...fact, resolves: [0] }]), /every raised path/);
  assert.throws(() => assess(s, [{ ...fact, read: 1, check: 1, resolves: [0] }]), /source term for terms/);
  assert.equal(s.report().calls.length, 4);
});

test('withdrawing a local answer requires fresh evidence before the review can finish', async t => {
  const root = mkdtempSync(join(tmpdir(), 'reopened-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  const s = await openSession(dir, input);
  const local = 'What happens for input 1?';
  pair(s, [{ cases: [local] }]);
  assess(s, [cover(s), { ...fact, resolves: [0, 1] }], [{ cases: [question] }]);
  pair(s);
  assess(s, [{ ...fact, answers: true, impact: { reopen: [1] } }]);
  const r = s.report();
  assert.equal(r.complete, false);
  assert.equal(r.inventoryComplete, true);
  assert.equal(r.leads[0].answer, '');
  assert.equal(r.progress.open, 1);
  const resumed = await openSession(dir);
  assert.deepEqual(resumed.report(), r);
  assert.equal(resumed.next().question, local);
  pair(resumed);
  assess(resumed, [{ ...fact, answers: true, impact: 'holds' }]);
  assert.equal(resumed.report().complete, true);
  assert.equal(resumed.report().leads[0].answer, resumed.report().decisions[2].requestId);
});

test('one exact calculation can be reused privately in either role while the opposite account stays blind', async () => {
  for (const role of ['read', 'check']) {
    const s = await openSession(null, input);
    for (const phase of ['read', 'check']) submit(s, { text: phase === role ? text + '\n\n' + offset : text });
    const lead = { cases: [question], [role]: 1, reuse: true };
    assert.throws(() => assess(s, [cover(s)], [{ ...lead, [role]: 0 }]), /unpaired paragraph/);
    assert.throws(() => assess(s, [cover(s)], [{ ...lead, read: 1, check: 0 }]), /paragraph/);
    assess(s, [cover(s)], [lead]);
    const blind = s.next();
    assert.equal(blind.phase, role === 'read' ? 'check' : 'read');
    assert.equal(blind.question, question);
    assert.ok(!JSON.stringify(blind).includes('gives exactly'));
    submit(s, { text: 'Input -1 => `x + 1` yields zero. [step.py:1]', caseParagraphs: [0] });
    const p = s.next();
    assert.equal(p.phase, 'assess');
    assert.deepEqual(p[role], [offset]);
    assess(s, [{ ...fact, conclusion: 'Input -1 => output 0.', answers: true, impact: 'holds' }]);
    const r = s.report();
    assert.equal(r.complete, true);
    assert.equal(r.calls.length, 5);
    assert.deepEqual(r.leads[0].reused, { role, index: 1 });
    assert.equal(r.decisions[1].sources[role], r.decisions[0].sources[role]);
  }
});

test('an unanswered speculation cannot be reused as an independent calculation', async () => {
  const s = await openSession(null, input);
  submit(s, { text: text + '\n\nOpen: What happens for -1? [step.py:1]' });
  submit(s, { text });
  assert.throws(() => assess(s, [cover(s)], [{ cases: [question], read: 1, reuse: true }]), /open observation/i);
  assess(s, [cover(s)], [{ cases: [question], read: 1 }]);
  pair(s);
  assert.equal(s.next().phase, 'assess');
  assert.equal(s.report().calls.length, 5);
  assert.equal(s.report().complete, false);
});

const related = [{ cases: [question], read: 0, check: 0 }, { cases: ['Which input yields zero?'], read: 0, check: 0 }];
const untagged = related.map(({ cases }) => ({ cases }));
const settle = { ...fact, conclusion: 'Input -1 => output 0.', impact: 'holds' };

test('leads citing the same pair share one blind investigation and survive replay', t => independentVerdicts(t, related));
test('untagged siblings share one investigation but reopen independently', t => independentVerdicts(t, untagged));

async function independentVerdicts(t, leads) {
  const root = mkdtempSync(join(tmpdir(), 'focused-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  const s = await openSession(dir, input);
  pair(s);
  assess(s, [cover(s)], leads);
  assert.equal(s.report().pending, 1);
  assert.deepEqual(s.next().cases, leads.flatMap(q => q.cases));
  for (const { cases } of leads) assert.ok(s.next().question.includes(cases[0]));
  assert.ok(!('batch' in s.next()));
  const zero = 'Solving `x + 1` = 0 => only -1 works. [step.py:1]';
  submit(s, { text: offset + '\n\n' + zero, caseParagraphs: [0, 1] });
  submit(s, { text: zero + '\n\n' + offset, caseParagraphs: [1, 0] });
  const p = s.next();
  assert.ok('batch' in p);
  assert.deepEqual(p.batch.map(q => q.question), leads.flatMap(q => q.cases));
  const first = { ...settle, answers: 0, check: 1 };
  const second = { ...settle, answers: 1, read: 1 };
  assert.throws(() => assess(s, [{ ...first, answers: true }]), /question index/);
  assert.throws(() => assess(s, [{ ...first, answers: 2 }]), /question index/);
  assert.throws(() => assess(s, [first, first]), /one decisive answer/);
  assert.throws(() => assess(s, [first, { ...second, impact: { reopen: [1] } }]), /premises/);
  assert.deepEqual((await openSession(dir)).next(), p);
  assess(s, [first, { ...second, impact: { reopen: [0] } }]);
  const r = s.report();
  assert.deepEqual(r.leads.map(q => q.answerFact), [0, 1]);
  assert.deepEqual(r.leads.map(q => q.impact), ['holds', { reopen: [0] }]);
  assert.equal(r.reopened.length, 1);
  assert.equal(r.pending, 1);
  assert.equal(r.coverage.line.checked, 0);
  assert.equal(r.calls.length, 6);
  const resumed = await openSession(dir);
  assert.deepEqual(resumed.report(), r);
  pair(resumed);
  assess(resumed, [cover(resumed)]);
  assert.equal(resumed.report().complete, true);
}

test('untagged leads on identical files stay separate when their premises differ', async () => {
  const s = await openSession(null, input);
  for (const role of ['read', 'check']) {
    assert.equal(s.next().phase, role);
    submit(s, { text: text + '\n\n' + offset });
  }
  assess(s, [cover(s), { read: 1, check: 1, conclusion: settle.conclusion }],
    untagged.map(({ cases }, read) => ({ cases, read })));
  assert.deepEqual(s.report().leads.map(q => q.premises), [[0], [1]]);
  assert.deepEqual(s.claim(4).requests.map(p => p.cases), untagged.flatMap(q => [q.cases, q.cases]));
});

test('automatic prerequisite batches respect each child’s parent scope', async () => {
  const s = await openSession(null, input);
  pair(s);
  assess(s, [cover(s)], untagged);
  pair(s);
  const first = 'Are negative inputs accepted?';
  const other = 'Can zero be returned?';
  const third = 'Is the input rounded?';
  assess(s, [], [
    { cases: [first], forQuestion: 0 }, { cases: [other], forQuestion: 1 }, { cases: [third], forQuestion: 0 },
  ]);
  assert.equal(s.report().pending, 2);
  assert.deepEqual(s.claim(4).requests.map(p => p.cases), [[first, third], [first, third], [other], [other]]);
});

test('a prerequisite for one question leaves its sibling free to close', async () => {
  const s = await openSession(null, input);
  pair(s);
  const leads = related.map(({ cases }) => ({ cases, group: 'negative cases' }));
  assess(s, [cover(s)], leads);
  pair(s);
  const child = { cases: ['Is the input constrained?'] };
  assert.throws(() => assess(s, [{ ...settle, answers: 0 }], [child]), /subquestions/);
  assess(s, [{ ...settle, answers: 0 }], [{ ...child, forQuestion: 1 }]);
  const [first, second] = s.report().leads;
  assert.ok(first.answer);
  assert.equal(second.answer, '');
  assert.equal(s.next().question, child.cases[0]);
  pair(s);
  assess(s, [{ ...settle, answers: true }]);
  assert.equal(s.next().question, leads[1].cases[0]);
  pair(s, [child]);
  const p = s.next();
  assert.ok('children' in p);
  assert.equal(p.children.length, 1);
  assess(s, [{ ...settle, answers: true }]);
  assert.equal(s.report().complete, true);
  assert.equal(s.report().leads[2].origins.length, 3);
});

test('a scoped prerequisite cannot revoke another answer or a shared child decision', async () => {
  const s = await openSession(null, input);
  pair(s);
  assess(s, [cover(s)], related);
  submit(s, { text: offset + '\n\n' + text, caseParagraphs: [0, null], leads: [
    { cases: ['Is zero representable?'] },
    { cases: ['Which inputs are allowed?'], forQuestion: 1 },
  ] });
  submit(s, { text: offset + '\n\n' + text, caseParagraphs: [0, null] });
  const batch = s.next();
  assert.ok('raisedForQuestion' in batch);
  assert.deepEqual(batch.raisedForQuestion, [null, 1]);
  assess(s, [
    { ...settle, answers: 0, finding: 'Zero produces a surprising result.' },
    { ...fact, read: 1, check: 1, resolves: [0] }, fact,
  ]);
  pair(s);
  const p = s.next();
  assert.ok('premises' in p);
  assert.deepEqual(p.premises, [{ conclusion: fact.conclusion }]);
  assess(s, [{ ...settle, answers: true, impact: { reopen: [0] } }]);
  assert.deepEqual(s.report().reopened[0].facts, [2]);
  assert.equal(s.report().findings.length, 1);
  assert.equal(s.next().question, related[1].cases[0]);
  pair(s);
  assess(s, [{ ...settle, answers: true }]);
  assert.equal(s.report().complete, true);
});

test('locally decided children do not restart a batch or suppress an unanswered sibling', async () => {
  const s = await openSession(null, input);
  pair(s);
  assess(s, [cover(s)], related);
  const child = { cases: ['Is zero representable?'] };
  const evidence = { text: offset + '\n\n' + text, caseParagraphs: [0, null] };
  submit(s, { ...evidence, leads: [child] });
  submit(s, evidence);
  assert.throws(() => assess(s, [{ ...settle, answers: 0, resolves: [0] }]), /separate evidence/);
  assess(s, [{ ...settle, answers: 0 }, { ...fact, read: 1, check: 1, resolves: [0] }]);
  const interim = s.report();
  assert.equal(interim.pending, 0);
  assert.equal(interim.parked.length, 1);
  assert.equal(interim.complete, false);
  assert.equal(interim.leads.length, 3);
  assert.ok(interim.leads[0].answer);
  assert.equal(interim.leads[1].answer, '');
  assert.equal(interim.leads[2].answer, interim.leads[2].decision);
  s.retry();
  assert.equal(s.next().question, related[1].cases[0]);
  pair(s);
  const p = s.next();
  assert.ok('children' in p);
  assert.equal(p.children.length, 1);
  assess(s, [{ ...settle, answers: true }]);
  assert.equal(s.report().complete, true);
});
