import assert from 'node:assert/strict';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const doc = { path: 'docs/rule.md', text: 'Increment the input.' };
const source = { path: 'src/add.py', text: 'def add(n): return n + 1' };
const other = { path: 'src/other.py', text: 'extra = 3' };
const paths = [doc.path, source.path];
const question = 'How is zero incremented?';
const rule = 'A number => `Increment` it. [docs/rule.md:1]';
const body = 'Any n => `add` returns n plus one. [src/add.py:1]';
const evidence = 'Zero => `add` returns 1 [src/add.py:1] as required by `Increment` [docs/rule.md:1].';
const text = body + '\n\n' + evidence;
const fact = { read: 0, check: 0, conclusion: 'Input n => n + 1.' };
const answer = { read: 1, check: 1, answers: true, conclusion: 'Zero => 1.', impact: 'holds' };
const submit = (s, value) => s.submit({ requestId: s.next().requestId, ...value });
const assess = (s, facts, leads = []) => submit(s, { facts, leads });
function coverage(s) {
  const { lines, checklist } = s.next();
  return { ...fact, lines, slots: [[0, checklist.count - 1]] };
}

async function start({ files = [source], leads = [{ cases: [question], paths }], residual = false, seed = false } = {}) {
  const s = await openSession(null, { task: 'Check the increment rule.', files: [doc, ...files] });
  const structure = { kind: 'passive', basis: 'One sentence.', units: [] };
  if (seed) s.source(s.next().requestId, [source.path]);
  submit(s, { text: seed ? rule + '\n\n' + evidence : rule, structure });
  submit(s, { text: rule, structure });
  assess(s, [{ ...(residual ? fact : coverage(s)), conclusion: 'Contract => increase the input.',
    finding: 'Provisional interpretation' }], leads);
  return s;
}

test('one blind pair covers the full source and a separate case, including private lookups and impact', async () => {
  const s = await start({ files: [source, other] });
  const [read, check] = s.claim(2).requests;
  assert.equal(s.progress().pending, 2);
  for (const p of [read, check]) {
    assert.equal(p.alongside, true);
    assert.equal(p.focus, source.path);
    assert.deepEqual(p.cases, [question]);
    assert.deepEqual(p.assigned, paths);
    assert.deepEqual(p.files.map(f => f.path), paths);
    assert.match(p.instructions, /entire focus file/);
    assert.match(p.instructions, /every assigned file in each case paragraph/);
    assert.ok(!p.remaining && !p.read && !p.check && !p.premises);
    assert.doesNotMatch(JSON.stringify(p), /Provisional interpretation|Contract =>/);
  }
  s.source(read.requestId, [other.path]);
  assert.throws(() => submit(s, { text: body, caseParagraphs: [0] }), /every assigned path/);
  submit(s, { text, caseParagraphs: [1], extraUnits: [['expression', 1, 1, 'embedded increment']] });
  assert.deepEqual(s.next(), check);
  submit(s, { text, caseParagraphs: [1] });
  const p = s.next();
  assert.deepEqual(p.files.map(f => f.path), [...paths, other.path]);
  assert.equal(p.premises[0].finding, 'Provisional interpretation');
  assert.match(JSON.stringify(p.checklist), /embedded increment/);
  const full = coverage(s);
  for (const selection of [{ lines: full.lines }, { slots: full.slots }]) {
    assert.throws(() => assess(s, [full, { ...answer, ...selection }]), /separate source paragraphs/);
  }
  assert.throws(() => assess(s, [full, { ...answer, read: 0, check: 0 }]), /evidence for case/);
  assess(s, [full, { ...answer, impact: { reopen: [0] } }]);
  const report = s.report();
  assert.equal(report.calls.length, 6);
  assert.equal(report.leads[0].focus, doc.path);
  assert.equal(report.leads[0].answer, p.requestId);
  assert.equal(report.reopened[0].decision, report.decisions[0].requestId);
  assert.deepEqual(report.findings, []);
  assert.ok(report.missing.some(u => u.path === doc.path));
  assert.ok(report.missing.every(u => u.path !== source.path));
  assert.deepEqual(s.progress().coverage, report.coverage);
});

test('connections beyond the question still require shared evidence from private lookups', async () => {
  const importing = { ...source, text: source.text + '\nfrom other import extra' };
  for (const both of [false, true]) {
    const s = await start({ files: [importing, other] });
    for (const phase of ['read', 'check']) {
      const p = s.next();
      assert.deepEqual(p.connections, [[2, other.path]]);
      assert.deepEqual(p.files.map(f => f.path), paths);
      let account = 'Input n => `add` increments it and imports `extra`. [src/add.py:1-2]';
      if (both || phase === 'read') {
        s.source(p.requestId, [other.path]);
        account += ' The imported `extra` is 3. [src/other.py:1]';
      }
      submit(s, { text: account + '\n\n' + evidence, caseParagraphs: [1] });
    }
    const facts = [coverage(s), answer];
    if (!both) {
      assert.throws(() => assess(s, facts), /Interaction needs shared evidence/);
      continue;
    }
    assess(s, facts);
    assert.deepEqual(s.progress().coverage.interaction, { required: 1, checked: 1 });
    for (let i = 0; i < 2; i++) submit(s, { text: 'Read `extra` => 3. [src/other.py:1]' });
    assess(s, [{ ...coverage(s), conclusion: 'Import => extra is 3.' }]);
    assert.equal(s.report().complete, true);
  }
});

test('answering a question alone leaves all source obligations pending', async () => {
  const s = await start();
  const before = s.report().missing;
  for (let i = 0; i < 2; i++) submit(s, { text: evidence, caseParagraphs: [0] });
  assess(s, [{ ...answer, read: 0, check: 0 }]);
  assert.deepEqual(s.report().missing, before);
  assert.equal(s.progress().progress.answered, 1);
  assert.ok(s.next().remaining && !s.next().cases);
  assert.equal(s.next().focus, source.path);
});

test('a whole batch needs separate verdicts and a missed case retries alone after source completion', async () => {
  const second = 'What happens to negative inputs?';
  const s = await start({ leads: [{ cases: [question, second], paths }] });
  assert.deepEqual(s.next().cases, [question, second]);
  for (let i = 0; i < 2; i++) submit(s, { text, caseParagraphs: [1, null] });
  const full = coverage(s);
  assert.throws(() => assess(s, [full, { ...answer, answers: 1 }]), /evidence for case/);
  assess(s, [full, { ...answer, answers: 0 }]);
  assert.equal(s.progress().inventoryComplete, true);
  assert.equal(s.progress().complete, false);
  assert.equal(s.progress().parked, 1);
  s.retry();
  for (const p of s.claim(2).requests) {
    assert.equal(p.focus, doc.path);
    assert.deepEqual(p.cases, [second]);
    assert.deepEqual(p.assigned, paths);
    assert.ok(!p.alongside && !p.remaining && !p.premises);
  }
});

test('source leads have independent premises, prerequisites still block and assigned evidence stays separate', async () => {
  const s = await start();
  const independent = { cases: ['What if n is a string?'], forSource: true };
  assert.throws(() => submit(s, { text, caseParagraphs: [1], leads: [{ ...independent, paths: [doc.path] }] }),
    /include the focus/);
  assert.throws(() => submit(s, { text, caseParagraphs: [1], leads: [{ ...independent, cases: [question], paths }] }),
    /ancestor/);
  submit(s, { text, caseParagraphs: [1], leads: [independent] });
  assert.ok(!s.next().raised);
  submit(s, { text, caseParagraphs: [1] });
  assert.deepEqual(s.next().raisedForSource, [true]);
  const caseFinding = { read: 1, check: 1, conclusion: answer.conclusion, finding: 'The rule lacks a domain.' };
  const facts = [coverage(s), caseFinding, answer];
  assert.throws(() => assess(s, facts, [{ ...independent, read: 1 }]), /source paragraphs/);
  assert.throws(() => assess(s, facts, [{ cases: ['Is zero allowed?'] }]), /subquestions/);
  assess(s, facts);
  const [parent, child] = s.report().leads;
  assert.ok(parent.answer);
  assert.deepEqual(parent.children, []);
  assert.deepEqual(child.premises, [0]);
  assert.equal(child.focus, source.path);
  assert.equal(s.progress().progress.open, 1);
});

test('a prerequisite only reaches source coverage through an explicit paragraph link', async () => {
  for (const linked of [false, true]) {
    const s = await start();
    const child = { cases: ['Is zero in scope?'], paths: [doc.path] };
    submit(s, { text, caseParagraphs: [1], leads: [child] });
    submit(s, { text, caseParagraphs: [1] });
    const finding = { read: 1, check: 1, conclusion: answer.conclusion, finding: 'Unclear domain.' };
    assess(s, [coverage(s), finding], linked ? [{ ...child, read: 0 }] : []);
    const [parent, prerequisite] = s.report().leads;
    assert.equal(parent.answer, '');
    assert.deepEqual(parent.children, ['']);
    assert.deepEqual(prerequisite.premises, linked ? [1, 0] : [1]);
    assert.equal(s.next().alongside, undefined);
  }
});

test('source queue order is stable and less flexible scopes get first choice', async () => {
  const wide = [...paths, other.path];
  const s = await start({ files: [source, other], leads: [
    { cases: ['How does extra change the result?'], paths: wide },
    { cases: [question], paths },
    { cases: ['What if n is fractional?'], paths, group: 'separate' },
  ] });
  assert.deepEqual(s.claim(6).requests.filter(p => p.phase === 'read').map(p => [p.focus, p.assigned, p.cases]), [
    [source.path, paths, [question]], [other.path, wide, ['How does extra change the result?']],
    [doc.path, paths, ['What if n is fractional?']],
  ]);
});

test('seeds, residual bundles and manual, retired or empty files keep their own schedules', async () => {
  const seeded = await start({ seed: true, leads: [{ cases: [question], paths, read: 1, reuse: true }] });
  assert.deepEqual(seeded.claim(3).requests.map(p => [p.focus, p.phase, p.cases]), [
    [source.path, 'read', undefined], [source.path, 'check', undefined], [doc.path, 'check', [question]],
  ]);
  const partial = await start({ residual: true });
  assert.ok(!partial.next().cases);
  const questionPacket = partial.claim(4).requests[2];
  assert.ok(questionPacket.remaining);
  assert.equal(questionPacket.focus, doc.path);
  for (const file of [{ ...source, text: '' }, { ...source, path: 'manual.txt' }, { ...source, path: 'legacy/add.py' }]) {
    const s = await start({ files: [file], leads: [{ cases: [question], paths: [doc.path, file.path] }] });
    assert.equal(s.progress().pending, 2);
    assert.ok(s.claim(4).requests.every(p => !p.alongside));
  }
});
