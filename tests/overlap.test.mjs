import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brief, caseGuide } from '../src/coordinator/evidence.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const focus = 'step.py';
const [a, b, c, privatePath] = ['a', 'b', 'c', 'witness'].map(name => 'examples/' + name + '.py');
const paths = [[b, focus], [a, focus]];
const question = i => 'What is step(' + i + ')?';
const paragraph = (scope, i) => 'Input ' + i + ' => output ' + (i + 1) + '. ' +
  scope.map(path => (path === focus ? '`step`' : '`expected`') + ' [' + path + ':1]').join(' ');
const seed = (scope, i) => paragraph([...scope, privatePath], i);
const submit = (s, value) => s.submit({ requestId: s.next().requestId, ...value });
const answer = i => ({ read: i, check: i, answers: i, impact: 'holds', conclusion: i + ' => ' + (i + 1) });

function journal(t) {
  const root = mkdtempSync(join(tmpdir(), 'overlap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'journal');
}

async function seeded({ dir = null, scopes = paths, roles = [], raised = [] } = {}) {
  const extra = [...new Set([...scopes.flat(), privatePath])].filter(p => p !== focus);
  const s = await openSession(dir, {
    task: 'Check step.', settings: { activeOnly: true, retiredPaths: ['examples'] },
    files: [{ path: focus, text: 'def step(x): return x + 1' },
      ...extra.map(path => ({ path, text: 'def expected(x): return x + 1\nother = 2' }))],
  });
  const leads = [];
  for (const role of ['read', 'check']) {
    const parts = [paragraph([focus], -1)];
    // Neither the sealed paragraph order nor the order of the paths is canonical.
    for (let i = scopes.length - 1; i >= 0; i--) {
      if ((roles[i] ?? 'read') !== role) continue;
      leads[i] = { cases: [question(i)], paths: [...scopes[i]].reverse(), [role]: parts.length, reuse: true };
      parts.push(seed(scopes[i], i));
    }
    if (parts.length > 1) s.source(s.next().requestId, extra);
    submit(s, { text: parts.join('\n\n'), leads: role === 'read' ? raised : [] });
  }
  const { lines, checklist } = s.next();
  submit(s, { leads, facts: [{ read: 0, check: 0, conclusion: '-1 => 0', lines, slots: [[0, checklist.count - 1]] }] });
  return s;
}

test('overlapping groups preserve interleaved case order, private seeds and both live reservations on replay', async t => {
  const scopes = [paths[0], paths[1], paths[0]];
  for (const role of ['read', 'check']) {
    const dir = journal(t);
    let s = await seeded({ dir, scopes, roles: scopes.map(() => role) });
    const { requests } = s.claim(scopes.length);
    assert.equal(requests.length, 1);
    const [blind] = requests;
    assert.equal(blind.phase, role === 'read' ? 'check' : 'read');
    assert.deepEqual(blind.assigned, [a, b, focus]);
    assert.deepEqual(blind.files.map(f => f.path), blind.assigned);
    assert.deepEqual(blind.cases, [0, 1, 2].map(question));
    assert.deepEqual(blind.casePaths, scopes);
    assert.ok(!(role in blind) && !('caseParagraphs' in blind));
    assert.doesNotMatch(JSON.stringify(blind), /witness|Input 0 =>/);
    s = await openSession(dir);
    assert.deepEqual(s.next(blind.requestId), blind);
    const text = scopes.map(paragraph).join('\n\n');
    assert.throws(() => submit(s, { text, caseParagraphs: [1, 0, 2] }), /establish case 0/);
    assert.throws(() => submit(s, { text, caseParagraphs: [0, 1, 0] }), /distinct evidence/);
    submit(s, { text, caseParagraphs: [0, 1, 2] });
    const [assessor] = s.claim(1).requests;
    assert.deepEqual(assessor[role], scopes.map(seed));
    assert.deepEqual(assessor.casePaths, scopes);
    s = await openSession(dir);
    assert.deepEqual(s.next(assessor.requestId), assessor);
    submit(s, { facts: [2, 1, 0].map(answer), leads: [] });
    const { scopeComplete, decisions, leads, calls } = s.report();
    assert.ok(scopeComplete);
    assert.equal(calls.length, 5);
    assert.equal(decisions[1].sources[role], decisions[0].sources[role]);
    assert.equal(decisions[1].sources[blind.phase], blind.requestId);
    assert.deepEqual(leads.map(q => q.reused), [3, 2, 1].map(index => ({ role, index })));
    assert.deepEqual(leads.map(q => q.paths), scopes);
    assert.deepEqual(leads.map(q => q.answerFact), [2, 1, 0]);
    assert.deepEqual((await openSession(dir)).report(), s.report());
  }
});

test('evidence on another line of a case-specific file cannot settle the batch', async () => {
  const s = await seeded();
  const second = paragraph([focus], 1) + ' `other` [' + a + ':2]';
  submit(s, { text: paragraph(paths[0], 0) + '\n\n' + second, caseParagraphs: [0, 1] });
  assert.throws(() => submit(s, { facts: [answer(0), answer(1)], leads: [] }), /shared citations/);
  assert.equal(s.progress().progress.answered, 0);
});

test('only the unanswered case retries with its original paths and two fresh accounts', async t => {
  const dir = journal(t);
  const s = await seeded({ dir });
  submit(s, { text: paragraph(paths[0], 0), caseParagraphs: [0, null] });
  submit(s, { facts: [answer(0)], leads: [] });
  const [closed, open] = s.report().leads;
  assert.ok(closed.answer && !open.answer);
  const replay = await openSession(dir);
  replay.retry();
  const { requests } = replay.claim(2);
  assert.deepEqual(requests.map(p => p.phase), ['read', 'check']);
  for (const p of requests) {
    assert.deepEqual(p.cases, [question(1)]);
    assert.deepEqual(p.assigned, paths[1]);
    assert.deepEqual(p.files.map(f => f.path), paths[1]);
    assert.ok(!('casePaths' in p));
    replay.submit({ requestId: p.requestId, text: paragraph(paths[1], 1), caseParagraphs: [0] });
  }
  submit(replay, { facts: [{ ...answer(0), answers: true, conclusion: '1 => 2' }], leads: [] });
  assert.deepEqual(replay.report().leads[0], closed);
  assert.ok((await openSession(dir)).report().scopeComplete);
});

test('disjoint scopes, opposite roles, different premises and reader grouping hints stay separate', async () => {
  const first = { cases: [question(0)], paths: paths[0] };
  const second = { cases: [question(1)], paths: paths[1] };
  for (const options of [
    { scopes: [paths[0], [a]] },
    { roles: ['read', 'check'] },
    { raised: [first] },
    { raised: [{ ...first, cases: [question(0), 'Another case?'] }, second] },
  ]) {
    const s = await seeded(options);
    const { requests } = s.claim(4);
    const cases = requests.filter(p => p.cases.includes(question(0)) || p.cases.includes(question(1)));
    assert.deepEqual(cases.map(p => p.cases), [[question(0)], [question(1)]]);
    assert.deepEqual(cases.map(p => p.assigned), options.scopes ?? paths);
  }
});

test('overlapping prerequisites remain independent even for one waiting parent', async () => {
  const s = await seeded();
  submit(s, { text: paths.map(paragraph).join('\n\n'), caseParagraphs: [null, null] });
  const leads = paths.map((scope, i) => ({
    cases: ['Prerequisite ' + i], paths: scope, check: i, reuse: true, forQuestion: 0,
  }));
  submit(s, { facts: [], leads });
  assert.deepEqual(s.claim(2).requests.map(p => p.assigned), paths);
});

test('the pair with more shared source wins without absorbing a third overlapping group', async () => {
  const shared = 'examples/shared.py';
  const scopes = [[a, focus], [b, shared, focus], [c, shared, focus]];
  const s = await seeded({ scopes });
  const { requests } = s.claim(scopes.length);
  assert.deepEqual(requests.map(p => [p.cases, p.assigned]), [
    [[question(0)], scopes[0]], [[question(1), question(2)], [b, c, shared, focus]],
  ]);
});

test('long case paths can outweigh the saving from a shared file and brief', async () => {
  const n = Buffer.byteLength(brief + caseGuide(true));
  const scopes = ['a', 'b'].map(name => ['examples/' + name.repeat(n) + '.py', focus]);
  const s = await seeded({ scopes });
  assert.deepEqual(s.claim(2).requests.map(p => p.assigned), scopes);
});
