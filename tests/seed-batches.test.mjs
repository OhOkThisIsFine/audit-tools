import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const focus = 'step.py';
const [a, b, c, d, privatePath] = ['alpha', 'beta', 'gamma', 'delta', 'witness'].map(name => 'extra/' + name + '.py');
const input = {
  task: 'Check step.', settings: { activeOnly: true, retiredPaths: ['extra'] },
  files: [{ path: focus, text: 'def step(x): return x + 1' },
    ...[a, b, c, d, privatePath].map(path => ({ path, text: path.slice(6, -3) + ' = 1\nother = 2' }))],
};
const scopes = [[focus], [a, focus]];
const question = i => 'What does step(' + i + ') return?';
const paragraph = (paths, i) => 'Input ' + i + ' => `step` adds 1. [step.py:1]' +
  paths.filter(p => p !== focus).map(p => ' See `' + p.slice(6, -3) + '` [' + p + ':1].').join('');
const submit = (s, reply) => s.submit({ requestId: s.next().requestId, ...reply });
const fact = i => ({ read: i, check: i, answers: i, conclusion: i + ' => ' + (i + 1), impact: 'holds' });

function journal(t) {
  const root = mkdtempSync(join(tmpdir(), 'nested-seeds-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'journal');
}

function seed(s, paths = scopes, role = 'read') {
  const base = paragraph([focus], -1);
  const seeded = paths.map((files, i) => paragraph([...files, privatePath], i));
  for (const phase of ['read', 'check']) {
    if (phase === role) s.source(s.next().requestId, [a, b, c, d, privatePath]);
    submit(s, { text: phase === role ? [base, ...seeded.slice().reverse()].join('\n\n') : base });
  }
  const { lines, checklist } = s.next();
  const original = { read: 0, check: 0, conclusion: '-1 => 0', lines, slots: [[0, checklist.count - 1]] };
  const leads = paths.map((files, i) => ({ cases: [question(i)], paths: files, [role]: paths.length - i, reuse: true }));
  submit(s, { facts: [original], leads });
  return seeded;
}

test('one blind reading covers nested scopes in either role and preserves private seeds through replay', async t => {
  for (const role of ['read', 'check']) {
    const dir = journal(t);
    const s = await openSession(dir, input);
    const seeded = seed(s, scopes, role);
    const { requests } = s.claim(2);
    assert.equal(requests.length, 1);
    const [blind] = requests;
    assert.equal(blind.phase, role === 'read' ? 'check' : 'read');
    assert.deepEqual(blind.files.map(f => f.path), scopes[1]);
    assert.deepEqual(blind.assigned, scopes[1]);
    assert.deepEqual(blind.cases, [question(0), question(1)]);
    assert.deepEqual(blind.casePaths, scopes);
    assert.match(blind.instructions, /casePaths/);
    assert.doesNotMatch(JSON.stringify(blind), /witness/);
    assert.ok(!(role in blind) && !('caseParagraphs' in blind));
    const resumed = await openSession(dir);
    assert.deepEqual(resumed.next(), blind);
    submit(resumed, { text: scopes.map(paragraph).join('\n\n'), caseParagraphs: [0, 1] });
    const packet = resumed.next();
    assert.deepEqual(packet.casePaths, scopes);
    assert.deepEqual(packet[role], seeded);
    assert.match(packet.instructions, /casePaths/);
    assert.throws(() => submit(resumed, { facts: [{ ...fact(0), answers: 1 }], leads: [] }), /evidence for case 1/);
    submit(resumed, { facts: [fact(1), fact(0)], leads: [] });
    const report = resumed.report();
    assert.ok(report.scopeComplete);
    assert.equal(report.calls.length, 5);
    assert.deepEqual(report.leads.map(q => q.paths), scopes);
    assert.deepEqual(report.leads.map(q => q.reused), [{ role, index: 2 }, { role, index: 1 }]);
    assert.deepEqual(report.leads.map(q => q.answerFact), [1, 0]);
    assert.deepEqual((await openSession(dir)).report(), report);
  }
});

test('the broader case still needs each original path and a term on shared lines', async () => {
  for (const [ref, error] of Object.entries({ '2': /shared citations/, '1-2': /Missing shared source term/ })) {
    const s = await openSession(null, input);
    seed(s);
    const short = paragraph([focus], 0);
    const reply = text => submit(s, { text: short + '\n\n' + text, caseParagraphs: [0, 1] });
    assert.throws(() => reply(short), /establish case 1/);
    reply(short + ' See `other` [' + a + ':' + ref + '].');
    assert.throws(() => submit(s, { facts: [fact(0), fact(1)], leads: [] }), error);
    assert.equal(s.report().progress.answered, 0);
  }
});

test('a narrow unanswered case retries alone with its original scope and two fresh accounts', async t => {
  const dir = journal(t);
  const s = await openSession(dir, input);
  seed(s);
  submit(s, { text: paragraph(scopes[1], 1), caseParagraphs: [null, 0] });
  submit(s, { facts: [{ ...fact(1), check: 0 }], leads: [] });
  const resumed = await openSession(dir);
  resumed.retry();
  assert.deepEqual(resumed.claim(2).requests.map(p => [p.phase, p.cases, p.assigned, p.casePaths]), [
    ['read', [question(0)], [focus], undefined], ['check', [question(0)], [focus], undefined],
  ]);
});

test('nested prerequisites for different parents stay separate and inherit no clarification', async () => {
  const s = await openSession(null, input);
  seed(s);
  const requestId = s.next().requestId;
  submit(s, { ask: 'Which inputs matter for the parent questions?' });
  s.answer({ requestId, answer: 'Both integers matter.' });
  assert.ok(s.next().clarifications);
  submit(s, { text: scopes.map(paragraph).join('\n\n'), caseParagraphs: [null, null] });
  const leads = scopes.map((paths, i) => ({
    cases: ['Child ' + i], paths, check: i, reuse: true, forQuestion: i,
  }));
  submit(s, { facts: [], leads });
  assert.deepEqual(s.claim(2).requests.map(p => [p.cases, p.assigned, p.clarifications]), [
    [['Child 0'], scopes[0], undefined], [['Child 1'], scopes[1], undefined],
  ]);
});

async function legacyJournal(t, version) {
  const dir = journal(t);
  await openSession(dir, input);
  const file = join(dir, 'snapshot.json');
  const { frozen } = JSON.parse(readFileSync(file, 'utf8'));
  frozen.version = version;
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  writeFileSync(file, JSON.stringify({ frozen, hash }));
  return dir;
}

test('v13 and v14 keep the smallest containing scope and first tie without forming unions', async t => {
  const paths = [[focus], [a, focus], [a, b, focus], [c, focus], [d, focus], [focus]];
  for (const version of [13, 14]) {
    const dir = await legacyJournal(t, version);
    const s = await openSession(dir);
    seed(s, paths);
    const { requests } = s.claim(paths.length);
    assert.deepEqual(requests.map(p => [p.assigned, p.cases, p.casePaths]), [
      [paths[3], [0, 3, 5].map(question), [paths[0], paths[3], paths[5]]],
      [paths[2], [1, 2].map(question), [paths[1], paths[2]]],
      [paths[4], [question(4)], undefined],
    ]);
    const resumed = await openSession(dir);
    for (const packet of requests) assert.deepEqual(resumed.next(packet.requestId), packet);
  }
});

test('v11 and v12 journals keep distinct nested assignments and replay outstanding dispatches', async t => {
  for (const version of [11, 12]) {
    const dir = await legacyJournal(t, version);
    const s = await openSession(dir);
    seed(s);
    const { requests } = s.claim(2);
    assert.deepEqual(requests.map(p => p.assigned), scopes);
    const resumed = await openSession(dir);
    for (const packet of requests) {
      assert.doesNotMatch(JSON.stringify(packet), /casePaths/);
      assert.deepEqual(resumed.next(packet.requestId), packet);
    }
  }
});
