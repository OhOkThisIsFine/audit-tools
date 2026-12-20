import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const input = { task: 'Check step.', files: [{ path: 'step.py', text: 'def step(x): return x + 1' }] };
const base = 'Input 1 => `step` returns 2. [step.py:1]';
const cases = ['What does step(-1) return?', 'What does step(2) return?'];
const calculations = ['Input -1 => `x + 1` gives 0. [step.py:1]', 'Input 2 => `x + 1` gives 3. [step.py:1]'];
const submit = (s, reply) => s.submit({ requestId: s.next().requestId, ...reply });
function originate(s, leads) {
  const { lines, checklist } = s.next();
  const fact = { read: 0, check: 0, conclusion: 'Input 1 => output 2.', lines, slots: [[0, checklist.count - 1]] };
  submit(s, { facts: [fact], leads });
}

function seed(s, role, references = []) {
  const paragraphs = calculations.map((text, i) => references[i]
    ? text + ' See `expected` in [' + references[i] + ':1].' : text);
  for (const phase of ['read', 'check']) {
    if (phase === role && references.length) s.source(s.next().requestId, references);
    submit(s, { text: phase === role ? [base, paragraphs[1], paragraphs[0]].join('\n\n') : base });
  }
  originate(s, cases.map((question, i) => ({ cases: [question], [role]: 2 - i, reuse: true })));
  return paragraphs;
}

test('each seed keeps its original receipt and private references in either role', async () => {
  const extra = [{ path: 'examples/low.py', text: 'expected = 0' }, { path: 'examples/high.py', text: 'expected = 3' }];
  for (const role of ['read', 'check']) {
    const other = role === 'read' ? 'check' : 'read';
    const s = await openSession(null, {
      ...input, files: [...input.files, ...extra], settings: { activeOnly: true, retiredPaths: ['examples'] },
    });
    const refs = extra.map(file => file.path);
    const seeded = seed(s, role, refs);
    const { requests } = s.claim(2);
    assert.equal(requests.length, 1);
    const [blind] = requests;
    assert.equal(blind.phase, other);
    assert.deepEqual(blind.cases, cases);
    assert.deepEqual(blind.files.map(file => file.path), ['step.py']);
    assert.doesNotMatch(JSON.stringify(blind), /low\.py|high\.py|`expected`/);
    assert.ok(!(role in blind) && !('caseParagraphs' in blind));
    assert.throws(() => submit(s, { text: seeded.join('\n\n'), caseParagraphs: [0, 1] }), /outside delivered/);
    submit(s, { text: [...calculations].reverse().join('\n\n'), caseParagraphs: [1, 0] });

    const packet = s.next();
    assert.ok('batch' in packet);
    assert.deepEqual(packet.batch.map(item => item.question), cases);
    assert.deepEqual(packet[role], seeded);
    assert.deepEqual(packet.caseParagraphs, { [role]: [0, 1], [other]: [1, 0] });
    assert.deepEqual(packet.files.map(file => file.path).sort(), ['step.py', ...refs].sort());
    const facts = [0, 1].map(i => ({
      [role]: i, [other]: 1 - i, answers: i, impact: 'holds', conclusion: calculations[i],
    }));
    assert.throws(() => submit(s, { facts: [{ ...facts[0], [other]: 0 }], leads: [] }), /same assigned case/);
    submit(s, { facts, leads: [] });
    const { calls, decisions, leads, scopeComplete } = s.report();
    assert.ok(scopeComplete);
    assert.equal(calls.length, 5);
    assert.deepEqual(leads.map(q => q.reused), [{ role, index: 2 }, { role, index: 1 }]);
    assert.deepEqual(leads.map(q => q.answerFact), [0, 1]);
    assert.equal(decisions[1].sources[role], decisions[0].sources[role]);
    assert.equal(decisions[1].sources[other], blind.requestId);
  }
});

test('only the uncorroborated case retries after restart and needs two new readings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'seeded-batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  const s = await openSession(dir, input);
  seed(s, 'read');
  submit(s, { text: calculations[0], caseParagraphs: [0, null] });
  const fact = { read: 0, check: 0, answers: 0, conclusion: 'Input -1 => output 0.', impact: 'holds' };
  assert.throws(() => submit(s, { facts: [{ ...fact, answers: 1 }], leads: [] }), /evidence for case 1/);
  submit(s, { facts: [fact], leads: [] });
  const report = s.report();
  assert.deepEqual(report.parked.map(work => work.question), [cases[1]]);
  assert.ok(report.leads[0].answer);
  assert.equal(report.leads[1].answer, '');
  const resumed = await openSession(dir);
  assert.deepEqual(resumed.report(), report);
  resumed.retry();
  for (const phase of ['read', 'check']) {
    const request = resumed.next();
    assert.equal(request.phase, phase);
    assert.deepEqual(request.cases, [cases[1]]);
    submit(resumed, { text: calculations[1], caseParagraphs: [0] });
  }
  submit(resumed, { facts: [{ ...fact, answers: true, conclusion: 'Input 2 => output 3.' }], leads: [] });
  const done = resumed.report();
  assert.ok(done.complete);
  assert.deepEqual(done.leads[0], report.leads[0]);
  assert.deepEqual((await openSession(dir)).report(), done);
});

test('opposite seed roles and unseeded questions each get their own independent work', async () => {
  const s = await openSession(null, input);
  for (const text of calculations) submit(s, { text: base + '\n\n' + text });
  const third = 'What does step(3) return?';
  originate(s, [
    { cases: [cases[0]], read: 1, reuse: true },
    { cases: [cases[1]], check: 1, reuse: true },
    { cases: [third] },
  ]);
  assert.deepEqual(s.claim(4).requests.map(p => [p.cases, p.phase]), [
    [[cases[0]], 'check'], [[cases[1]], 'read'], [[third], 'read'], [[third], 'check'],
  ]);
});
