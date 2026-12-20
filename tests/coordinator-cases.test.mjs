import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const input = {
  task: 'Check closing a multiline prompt.',
  files: [{ path: 'prompt.js', text: "const close = lines => lines.join('\\n') || null;" }],
};
const cases = ['What does close return with a usable line?', 'What does close return with no lines?'];
const usable = 'Closing with one line => `join` returns its text. [prompt.js:1]';
const empty = 'Closing with no lines => `join` gives an empty string and close returns `null`. [prompt.js:1]';
const submit = (s, data) => s.submit({ requestId: s.next().requestId, ...data });
const assess = (s, facts, leads = []) => submit(s, { facts, leads });
const fact = { read: 0, check: 0, conclusion: 'Usable line => the prompt returns the buffered text.' };
const answer = { ...fact, impact: 'holds' };
function coverage(s) {
  const { checklist, lines } = s.next();
  return { ...fact, lines, slots: [[0, checklist.count - 1]] };
}

test('only the independently corroborated case closes, even with identical source and full coverage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'prompt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  const s = await openSession(dir, input);
  submit(s, { text: usable });
  submit(s, { text: usable });
  const covered = coverage(s);
  assert.throws(() => assess(s, [covered], [{ question: cases.join(' ') }]), /question/);
  for (const invalid of [[], 'empty', [' '], [cases[0], ' ' + cases[0]]]) {
    assert.throws(() => assess(s, [covered], [{ cases: invalid }]), /case/);
  }
  assess(s, [covered], [{ cases }]);
  assert.equal(s.report().pending, 1);
  assert.deepEqual(s.next().cases, cases);
  const text = usable + '\n\n' + empty;
  for (const caseParagraphs of [undefined, [0], [0, 0], [0, 2], [0, '1']]) {
    assert.throws(() => submit(s, { text, caseParagraphs }), /case/i);
  }
  submit(s, { text, caseParagraphs: [0, 1] });
  assert.ok(!('caseParagraphs' in s.next()));
  submit(s, { text: usable, caseParagraphs: [0, null] });
  const packet = s.next();
  assert.ok('caseParagraphs' in packet);
  assert.deepEqual(packet.caseParagraphs, { read: [0, 1], check: [0, null] });
  assert.throws(() => assess(s, [{ ...answer, answers: true }]), /question index/);
  const first = { ...answer, answers: 0, finding: 'Closing early returns usable text.' };
  assert.throws(() => assess(s, [first, { ...answer, read: 1, answers: 1 }]), /same assigned case/);
  assert.throws(() => assess(s, [{ ...first, answers: 1 }]), /evidence for case 1/);
  assert.throws(() => assess(s, [{ ...fact, read: 1, finding: 'Empty input is lost.' }]), /same assigned case/);
  assert.deepEqual(s.next(), packet);
  assess(s, [first]);
  const r = s.report();
  assert.ok(r.inventoryComplete);
  assert.equal(r.complete, false);
  assert.equal(r.scopeComplete, false);
  assert.equal(r.dependenciesReconciled, false);
  assert.equal(r.progress.answered, 1);
  assert.equal(r.progress.open, 1);
  assert.ok(r.leads[0].answer);
  assert.equal(r.leads[1].answer, '');
  assert.deepEqual(r.parked.map(p => p.question), [cases[1]]);
  assert.equal(r.findings.length, 1);

  const resumed = await openSession(dir);
  assert.deepEqual(resumed.report(), r);
  resumed.retry();
  assert.deepEqual(resumed.next().cases, [cases[1]]);
  for (const phase of ['read', 'check']) {
    assert.equal(resumed.next().phase, phase);
    submit(resumed, { text: empty, caseParagraphs: [0] });
  }
  assess(resumed, [{ ...answer, answers: true, conclusion: 'Empty input => null.' }]);
  const done = resumed.report();
  assert.equal(done.complete, true);
  assert.deepEqual(done.leads[0], r.leads[0]);
  assert.equal(done.leads[1].impact, 'holds');
  assert.deepEqual((await openSession(dir)).report(), done);
});

test('an open observation can explain a missing answer without inventing another question', async () => {
  const s = await openSession(null, input);
  submit(s, { text: usable });
  submit(s, { text: usable });
  assess(s, [coverage(s)], [{ cases: [cases[1]] }]);
  submit(s, { text: empty, caseParagraphs: [0] });
  submit(s, { text: 'Open: I cannot establish the empty result.', caseParagraphs: [0] });
  assert.throws(() => assess(s, [{ ...answer, answers: true }]), /open observation/);
  assess(s, []);
  assert.equal(s.report().progress.open, 1);
  assert.deepEqual(s.report().parked.map(p => p.question), [cases[1]]);
  s.retry();
  assert.deepEqual(s.next().cases, [cases[1]]);
});

test('one reused paragraph never seeds a second case, including a grouped reader origin', async () => {
  const s = await openSession(null, input);
  submit(s, { text: usable, leads: [{ cases }] });
  submit(s, { text: usable + '\n\n' + empty });
  const seed = { check: 1, reuse: true };
  const covered = coverage(s);
  assert.throws(() => assess(s, [covered], [{ ...seed, cases }]), /only one/);
  assert.throws(() => assess(s, [covered], cases.map(q => ({ ...seed, cases: [q] }))), /only one/);
  assess(s, [covered], [{ ...seed, cases: [cases[1]] }]);
  const { requests } = s.claim(3);
  assert.deepEqual(requests.map(p => [p.cases, p.phase]), [
    [[cases[0]], 'read'], [[cases[0]], 'check'], [[cases[1]], 'read'],
  ]);
  assert.deepEqual(s.report().leads.map(q => q.reused), [undefined, { role: 'check', index: 1 }]);
});

test('automatic batches match the whole assigned path set regardless of order', async () => {
  const fixture = 'examples/prompt.js';
  const s = await openSession(null, {
    ...input, files: [...input.files, { path: fixture, text: 'close([])' }],
    settings: { activeOnly: true, retiredPaths: ['examples'] },
  });
  submit(s, { text: usable });
  submit(s, { text: usable });
  const paths = [fixture, 'prompt.js'];
  const separate = ['Does close change the input?'];
  assess(s, [coverage(s)], [
    { cases: [cases[0]], paths }, { cases: separate }, { cases: [cases[1]], paths: [...paths].reverse() },
  ]);
  const [left, right, solo, other] = s.claim(4).requests;
  for (const p of [left, right]) {
    assert.deepEqual(p.cases, cases);
    assert.deepEqual(p.assigned, paths);
  }
  for (const p of [solo, other]) {
    assert.deepEqual(p.cases, separate);
    assert.deepEqual(p.files.map(f => f.path), ['prompt.js']);
  }
});

test('conflicting group suggestions stay separate from automatic batches', async () => {
  const s = await openSession(null, input);
  const others = ['What if the line is blank?', 'What if a line contains spaces?'];
  submit(s, { text: usable, leads: [{ cases }, { cases: [others[0]] }] });
  submit(s, { text: usable, leads: [{ cases: [...cases].reverse() }, { cases: [others[1]] }] });
  assess(s, [coverage(s)]);
  assert.equal(s.report().progress.open, 4);
  assert.deepEqual(s.claim(6).requests.map(p => p.cases), [
    [cases[0]], [cases[0]], [cases[1]], [cases[1]], others, others,
  ]);
});

test('reader-raised cases need distinct local evidence even when both readers raise them', async () => {
  const s = await openSession(null, input);
  for (const phase of ['read', 'check']) {
    assert.equal(s.next().phase, phase);
    submit(s, { text: usable + '\n\n' + empty, leads: [{ cases }] });
  }
  const packet = s.next();
  assert.ok('raised' in packet);
  assert.deepEqual(packet.raised, [...cases, ...cases]);
  assert.throws(() => assess(s, [{ ...coverage(s), resolves: [0, 1, 2, 3] }]), /separate facts/);
  const first = { ...coverage(s), resolves: [0, 2] };
  const second = { read: 1, check: 1, conclusion: 'No lines => null.', resolves: [1, 3] };
  assert.throws(() => assess(s, [first, { ...second, check: 0 }]), /separate evidence/);
  assess(s, [first, second]);
  const r = s.report();
  assert.equal(r.complete, true);
  assert.deepEqual(r.leads.map(q => [q.answerFact, q.origins.length]), [[0, 2], [1, 2]]);
});
