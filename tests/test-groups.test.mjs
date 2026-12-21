import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exchange } from '../src/coordinator/host.mjs';
import { openSession } from '../src/coordinator/session.mjs';
import { testGroups } from '../src/coordinator/test-groups.mjs';

const implementation = 'utils/step.js';
const paths = ['test/first.js', 'test/second.js'];
const files = paths.map((path, i) => ({
  path, text: "import { step } from '../utils/step.js';\nexport const result = step(" + i + ');',
}));
const input = { task: 'Check the two results.', files: [
  ...files, { path: implementation, text: 'export const step = n => n + 1;' },
] };
const question = 'Does a second import run step again?';

function journal(t) {
  const root = mkdtempSync(join(tmpdir(), 'test-groups-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'journal');
}

function account({ requestId, tests, phase }) {
  return { requestId, tests: tests.map(({ focus }, i) => ({ focus, rows: [
    [phase + ' input ' + i + ' => `step` returns ' + (i + 1) + '.', [i, 1, 2], [implementation, 1]],
  ] })) };
}

function decision({ requestId, tests }) {
  return { requestId, tests: tests.map(({ focus, lines, checklist }, i) => ({
    focus, rows: [[0, 0, 'Input ' + i + ' => ' + (i + 1), lines, [[0, checklist.count - 1]]]], leads: [],
  })) };
}

test('grouped readers see both complete tests, keep lookups private and inspect gaps per file', async () => {
  const s = await openSession(null, input);
  const [read, check] = s.claim(2).requests;
  assert.deepEqual([read.phase, check.phase], ['read', 'check']);
  for (const p of [read, check]) {
    assert.deepEqual(p.tests.map(t => t.focus), paths);
    assert.deepEqual(p.files.map(f => f.spans), files.map(f => [[1, 2, f.text]]));
    for (const part of p.tests) {
      assert.deepEqual(part.connections, [[1, implementation]]);
      assert.ok(!('read' in part) && !('check' in part));
    }
  }
  const { requestId } = read;
  s.source(requestId, [implementation]);
  const draft = account(read);
  draft.tests[1].rows = [['Calling `step` => returns 2.', [1, 2]]];
  const remaining = { tests: [{ focus: paths[1], lines: [[1, 1]], interactions: [[1, implementation]] }] };
  const before = s.report();
  assert.deepEqual(await s.reviewer(requestId).inspect(draft), { ok: true, requestId, remaining });
  assert.deepEqual(s.inspect(draft), remaining);
  assert.throws(() => s.validate(account(check)), /outside delivered/);
  const invalid = account(read);
  invalid.tests[1].rows = [['Calling `step` => returns 2.', [1, 1, 3]]];
  assert.throws(() => s.submit(invalid), /outside delivered/);
  assert.deepEqual(s.report(), before);
  s.submit(account(read));
  assert.deepEqual(s.next(check.requestId), check);
  assert.throws(() => s.validate(account(check)), /outside delivered/);
});

test('a clarification seen by a grouped assessor stays private across every member', async () => {
  const s = await openSession(null, input);
  for (const p of s.claim(2).requests) {
    s.source(p.requestId, [implementation]);
    s.submit(account(p));
  }
  const { requestId } = s.next();
  s.submit({ requestId, ask: 'What policy applies?' });
  s.answer({ requestId, answer: 'Private P.' });
  const draft = decision(s.next());
  draft.tests[1].rows[0][2] = 'Input 1 => policy P applies.';
  draft.tests[1].rows[0][3] = [1];
  s.submit(draft);
  for (const p of s.claim(4).requests.filter(p => p.focus === paths[1])) {
    s.source(p.requestId, [implementation]);
    s.submit({ requestId: p.requestId, text: 'Calling `step` => result two. [test/second.js:2] [utils/step.js:1]' });
  }
  const [a] = s.claim(3).requests;
  assert.equal(a.focus, paths[1]);
  assert.ok(!a.previous);
});

test('every grouped reply must match the ordered test files exactly once', async () => {
  const s = await openSession(null, input);
  const [p] = s.claim(1).requests;
  s.source(p.requestId, [implementation]);
  const { requestId, tests: [first, second] } = account(p);
  for (const tests of [[first], [second, first], [first, first], [first, second, second],
    [first, { ...second, requestId }], [first, { ...second, usage: {} }]]) {
    assert.throws(() => s.submit({ requestId, tests }), /test reply|per test file/);
  }
  assert.throws(() => s.submit({ ...account(p), rows: [] }), /Unexpected field/);
  assert.deepEqual(s.next(requestId), p);
  assert.equal(s.report().calls.length, 0);
});

test('grouped assessments commit atomically and replay separate cases, residuals and pending IDs', async t => {
  const dir = journal(t);
  let s = await openSession(dir, input);
  const [read, check, ...other] = s.claim(4).requests;
  assert.deepEqual(other.map(p => p.focus), [implementation, implementation]);
  for (const p of [check, read]) {
    assert.deepEqual(s.next(p.requestId), p);
    s.source(p.requestId, [implementation]);
    const draft = account(p);
    if (p === check) draft.tests[0].leads = [{ cases: [question] }];
    s.submit(draft);
    s = await openSession(dir);
  }
  const [assessor] = s.claim(3).requests;
  const { requestId, tests } = assessor;
  assert.equal(assessor.phase, 'assess');
  assert.equal(assessor.files.filter(f => f.path === implementation).length, 1);
  assert.deepEqual(tests[0].raised, [question]);
  assert.ok(!('raised' in tests[1]));
  for (const [i, part] of tests.entries()) {
    assert.deepEqual(part.lines, [[1, 2]]);
    for (const phase of ['read', 'check']) {
      assert.equal(part[phase].length, 1);
      assert.ok(part[phase][0].startsWith(phase + ' input ' + i));
      assert.ok(part[phase][0].includes('[' + part.focus + ':1-2]'));
    }
  }
  s = await openSession(dir);
  assert.deepEqual(s.next(requestId), assessor);
  const reviewer = s.reviewer(requestId);
  for (const path of paths) {
    assert.ok(reviewer.read('accounts').includes(path));
    assert.ok(reviewer.read('checklist').includes(path));
  }
  const before = s.report();
  const invalid = decision(assessor);
  invalid.tests[1].rows[0][0] = 1;
  assert.throws(() => s.submit(invalid), /Unknown read paragraph/);
  assert.deepEqual(s.report(), before);
  assert.deepEqual((await openSession(dir)).report(), before);
  const partial = decision(assessor);
  partial.tests[1].rows[0][3] = [1];
  const lines = [[2, 2]];
  const remaining = { tests: [{ focus: paths[1], lines, slots: [], candidates: [{ facts: [0], lines }] }] };
  const expected = { ok: true, requestId, remaining };
  assert.deepEqual(await reviewer.inspect(partial), expected);
  assert.deepEqual(exchange(s, 3, { op: 'validate', value: partial }), expected);
  assert.deepEqual(s.report(), before);
  s.submit(partial);
  const { calls, decisions, leads, missing } = s.report();
  assert.equal(calls.length, 3);
  assert.deepEqual(decisions.map(d => d.focus), paths);
  assert.notEqual(decisions[0].requestId, decisions[1].requestId);
  for (const [i, d] of decisions.entries()) {
    for (const call of calls) {
      const id = call.phase === 'assess' ? d.requestId : d.sources[call.phase];
      assert.deepEqual(call.tests[i], { requestId: id, focus: d.focus });
    }
  }
  assert.deepEqual(leads.map(q => [q.focus, q.decision]), [[paths[0], decisions[0].requestId]]);
  assert.deepEqual(missing.filter(u => u.path !== implementation).map(u => [u.path, u.kind, u.start]),
    [[paths[1], 'line', 2]]);
  const pending = s.claim(6).requests;
  assert.equal(pending.length, 4);
  for (const p of pending) {
    assert.ok(!('tests' in p));
    if (p.focus === paths[0]) assert.deepEqual(p.cases, [question]);
    else {
      assert.equal(p.focus, paths[1]);
      assert.deepEqual(p.remaining.lines, lines);
      assert.ok(!('cases' in p));
    }
  }
  const resumed = await openSession(dir);
  for (const p of [...pending, ...other]) assert.deepEqual(resumed.next(p.requestId), p);
  assert.deepEqual(resumed.report(), s.report());
});

test('automatic review bills one call per grouped phase and still credits both interactions', async () => {
  const s = await openSession(null, input);
  const report = await s.run((p, lookup) => {
    let reply;
    if (p.tests) {
      if (p.phase !== 'assess') lookup([implementation]);
      reply = p.phase === 'assess' ? decision(p) : account(p);
    } else {
      reply = p.phase === 'assess'
        ? { rows: [[0, 0, 'Any input => add one.', p.lines, [[0, p.checklist.count - 1]]]], leads: [] }
        : { rows: [['Any input => `step` adds one.', [0, 1]]] };
    }
    return { ...reply, requestId: p.requestId, usage: { inputTokens: 1 } };
  }, 2);
  assert.equal(report.complete, true);
  assert.equal(report.calls.length, 6);
  assert.equal(report.metering.usage.inputTokens, 6);
  const selections = row => Buffer.byteLength(JSON.stringify(row)) - Buffer.byteLength(JSON.stringify([row[2]]));
  const total = report.decisions.flatMap(d => d.facts).reduce((n, f) =>
    n + selections([f.read, f.check, f.conclusion, f.lines, f.slots]), 0);
  assert.equal(report.responseBytes.selections, total);
  assert.equal(report.decisions.length, 3);
  assert.deepEqual(report.coverage.interaction, { required: 2, checked: 2 });
});

test('a version 15 reservation stays independent of later test grouping and row instructions', async t => {
  const dir = journal(t);
  await openSession(dir, input);
  const path = join(dir, 'snapshot.json');
  const { frozen } = JSON.parse(readFileSync(path, 'utf8'));
  frozen.version = 15;
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  writeFileSync(path, JSON.stringify({ frozen, hash }));
  const previous = await openSession(dir);
  const { requests } = previous.claim(4);
  assert.deepEqual(requests.map(p => p.focus), [paths[0], paths[0], paths[1], paths[1]]);
  for (const p of requests) {
    assert.equal(p.tests, undefined);
    assert.equal(p.functions, undefined);
    assert.doesNotMatch(p.instructions, /rows replace/);
  }
  previous.submit({ requestId: requests[0].requestId, rows: [['Calling `step` => 1.', [0, 1, 2]]] });
  const restored = await openSession(dir);
  assert.deepEqual(restored.report(), previous.report());
  for (const p of requests.slice(1)) assert.deepEqual(restored.next(p.requestId), p);
});

test('a group needs a common implementation and fits the measured inventory size', () => {
  const work = (focus, targets, count = targets.length) => ({
    focus, units: [...targets.map(target => ({ kind: 'interaction', target })),
      ...Array(count - targets.length).fill({ kind: 'line' })],
  });
  const a = work('test/a.js', ['x.js']), b = work('test/b.js', ['x.js', 'y.js']);
  const c = work('test/c.js', ['y.js']);
  const d = work('test/d.js', ['y.js'], 1765);
  const e = work('test/e.js', ['test/shared.js']), f = work('test/f.js', ['test/shared.js']);
  const g = work('lib/g.js', ['x.js']);
  const pool = new Set([a, b, c, d, e, f, g]);
  const groups = testGroups(pool);
  assert.deepEqual(groups.get(a), [a, b]);
  assert.equal(groups.get(a), groups.get(b));
  assert.deepEqual([...pool], [c, d, e, f, g]);
});

test('a group clarification blocks its role alone and cannot smuggle a partial result', async () => {
  const s = await openSession(null, input);
  const [a, b] = s.claim(2).requests;
  const ask = 'Which runtime matters?';
  s.source(a.requestId, [{ path: implementation, start: 1, end: 1 }]);
  assert.throws(() => s.submit({ ...account(a), ask }), /Unexpected field/);
  s.submit({ requestId: a.requestId, ask });
  assert.deepEqual(s.next(b.requestId), b);
  const [unrelated] = s.claim(2).requests;
  assert.equal(unrelated.focus, implementation);
  s.answer({ requestId: a.requestId, answer: 'Modern Node.' });
  const [again] = s.claim(3).requests;
  assert.equal(again.phase, a.phase);
  assert.deepEqual(again.excerpts, [{ path: implementation, start: 1, end: 1, text: input.files[2].text }]);
  assert.ok(!again.files.some(f => f.path === implementation));
  assert.equal(s.validate(account(again)), true);
  assert.throws(() => s.validate(account(b)), /outside delivered source/);
  assert.deepEqual(again.tests[0].clarifications, [{ question: ask, answer: 'Modern Node.' }]);
  assert.deepEqual(s.next(b.requestId), b);
});
