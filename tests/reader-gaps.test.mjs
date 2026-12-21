import assert from 'node:assert/strict';
import test from 'node:test';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { ranges } from '../src/coordinator/evidence.mjs';
import { exchange } from '../src/coordinator/host.mjs';
import { readerGaps } from '../src/coordinator/reader-gaps.mjs';
import { createReviewer } from '../src/coordinator/reviewer.mjs';
import { openSession } from '../src/coordinator/session.mjs';
import { reviewerView } from '../src/coordinator/view.mjs';

const task = 'Check the result of calling run.';
const files = [
  { path: 'app.ts', text: "import { twice } from './lib.js';\nexport function run(n) {\n  return twice(n);\n}\n// end" },
  { path: 'lib.ts', text: 'export const twice = n => n * 2;' },
];
const partial = [
  'Importing `twice` => defines run. [app.ts:1-2]',
  'A call => returns `twice(n)`. [app.ts:3-4]',
  'The helper => computes `n * 2`. [lib.ts:1]',
  '  Open: Is there another exit? [app.ts:1-5] [lib.ts:1]',
].join('\r\n \r\n');
const complete = 'Calling `run` with 4 => `n * 2` gives 8. [app.ts:3-5] [lib.ts:1] [app.ts:1-2]';

function packetFor(focus, source, fields = {}) {
  return reviewerView({ requestId: 'test', phase: 'check', instructions: 'Read.', focus,
    files: source, available: [focus], excerpts: [], ...fields });
}

test('private previews require the use and target together and a whole function in one paragraph', async () => {
  const s = await openSession(null, { task, files });
  const [a, b] = s.claim(2).requests;
  assert.deepEqual(a.functions, [[2, 4]]);
  const { requestId } = a;
  const draft = { requestId, text: partial };
  const before = structuredClone(draft);
  const reviewer = s.reviewer(requestId);
  await assert.rejects(reviewer.inspect(draft), /outside delivered source/);
  s.source(requestId, ['lib.ts']);
  const remaining = { lines: [[5, 5]], interactions: [[1, 'lib.ts']], functions: [[2, 4]] };
  const expected = { ok: true, requestId, remaining };
  const report = s.report();
  assert.equal(await reviewer.validate(draft), true);
  assert.deepEqual(await reviewer.inspect(draft), expected);
  assert.deepEqual(exchange(s, 2, { op: 'validate', value: draft }), expected);
  assert.deepEqual(await createReviewer(a, undefined, () => true).inspect(draft), expected);
  assert.deepEqual(await reviewer.inspect({ requestId, rows: [['Calling `run` => invokes it.', [0, 2, 4]]] }),
    { ok: true, requestId, remaining: { lines: [[1, 1], [5, 5]], interactions: [[1, 'lib.ts']] } });
  assert.deepEqual(await reviewer.inspect({ requestId, text: complete }), { ok: true, requestId });
  assert.deepEqual(draft, before);
  assert.deepEqual(s.report(), report);
  assert.deepEqual(s.next(b.requestId), b);
  await assert.rejects(s.reviewer(b.requestId).inspect({ ...draft, requestId: b.requestId }), /outside delivered source/);
  // A private supplement from the other account cannot add a requirement to this draft.
  s.submit({ requestId: b.requestId, text: 'Loading `run` => defines it. [app.ts:1-5]',
    extraUnits: [['function', 1, 5, 'private body']] });
  assert.deepEqual(await reviewer.inspect(draft), expected);
  s.submit(draft);
  assert.equal(s.next().phase, 'assess');
  assert.equal(s.report().coverage.line.checked, 0);
});

test('a coverage-free question has no preview and a joint review cannot count its case paragraph', () => {
  const packet = packetFor('app.ts', files, {
    assigned: ['app.ts', 'lib.ts'], cases: ['What happens with four?'], connections: [[1, 'lib.ts']], functions: [[2, 4]],
  });
  const draft = { text: complete + '\n\nDefinition of `run` => public binding. [app.ts:2]', caseParagraphs: [0] };
  assert.equal(readerGaps(packet, draft), undefined);
  assert.match(createReviewer(packet).read('brief'), /^Assignment: listed cases\./);
  assert.equal(readerGaps({ ...packet, remaining: { lines: [[1, 5]] } }, draft), undefined);
  const joint = { ...packet, alongside: true };
  assert.doesNotMatch(createReviewer(joint).read('brief'), /^Assignment: listed cases\./);
  assert.deepEqual(readerGaps(joint, draft), {
    lines: [[1, 1], [3, 5]], interactions: [[1, 'lib.ts']], functions: [[2, 4]],
  });
  assert.equal(readerGaps(joint, { text: complete, caseParagraphs: [null] }), undefined);
  assert.equal(readerGaps(joint, { need: ['lib.ts'] }), undefined);
  assert.equal(readerGaps(joint, { ask: 'Which cases?' }), undefined);
  assert.equal(readerGaps({ ...joint, phase: 'assess' }, draft), undefined);
});

test('sparse assignments ignore extra context and a single citation can span multiple remaining ranges', () => {
  const focus = 'src/[task].js';
  const packet = packetFor(focus, [{ path: focus, text: 'run\n'.repeat(10) }], {
    cases: ['What runs?'], remaining: { lines: [[2, 3], [5, 6], [8, 9]] },
  });
  const draft = { text: 'Loading `run` => defines it. [src/[task].js:1-5] [src/[task].js:9]', caseParagraphs: [null] };
  assert.deepEqual(readerGaps(packet, draft), { lines: [[6, 6], [8, 8]] });
  assert.equal(readerGaps(packet, { ...draft, text: draft.text + ' [src/[task].js:1-10]' }), undefined);
  const excerpts = packetFor(focus, [], { excerpts: [
    { path: focus, start: 2, end: 3, text: 'run\nrun\n' }, { path: 'context', start: 1, end: 1, text: 'see\n' },
    { path: focus, start: 8, end: 9, text: 'run\nrun\n' },
  ] });
  assert.deepEqual(readerGaps(excerpts, { text: 'Open: Unknown scope.' }), { lines: [[2, 3], [8, 9]] });
});

test('a function-only reassignment checks its body without reopening line obligations', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.js', text: 'function run() {\n  return 1;\n}' }] });
  const text = 'Calling `run` => returns 1. [a.js:1-3]';
  for (const { requestId } of s.claim(2).requests) s.submit({ requestId, text });
  const [p] = s.claim(1).requests;
  const slots = ranges(expandChecklist(p.checklist).filter(([, kind]) => kind !== 'function').map(([i]) => i));
  s.submit({ requestId: p.requestId, leads: [], facts: [
    { read: 0, check: 0, conclusion: 'Call => returns one.', lines: p.lines, slots },
  ] });
  const [residual] = s.claim(1).requests;
  assert.deepEqual(residual.remaining.lines, []);
  const { requestId } = residual;
  const draft = { requestId, text: 'Calling `run` => invokes it. [a.js:1]\n\nBody => `return 1`. [a.js:2-3]' };
  assert.deepEqual(s.inspect(draft), { functions: [[1, 3]] });
  assert.equal(s.inspect({ requestId, text }), undefined);
});

test('only the current draft contributes manual and supplemental functions, with identical spans shown once', () => {
  const packet = packetFor('a', [{ path: 'a', text: 'f\ng\nh' }]);
  const units = [['function', 1, 3, 'outer'], ['function', 1, 3, 'second label'], ['expression', 1, 2, 'operation']];
  const text = 'Load `f` => invokes it. [a:1]\n\nCall `g` => runs h. [a:2-3]';
  assert.equal(readerGaps(packet, { text }), undefined);
  for (const extra of [{ extraUnits: units }, { structure: { kind: 'source', basis: 'manual', units } }]) {
    assert.deepEqual(readerGaps(packet, { text, ...extra }), { functions: [[1, 3]] });
  }
  const empty = packetFor('a', [{ path: 'a', text: '' }]);
  assert.equal(readerGaps(empty, { text: 'No text => no code. [a:0]' }), undefined);
});

test('a grouped reader cannot fill one test’s omissions with another test’s citations', async () => {
  const tests = ['a.test.ts', 'b.test.ts'].map(path => ({
    path, text: "import { twice } from './lib.js';\nexport const result = twice(4);",
  }));
  const s = await openSession(null, { task, files: [...tests, files[1]] });
  const [p] = s.claim(1).requests;
  const { requestId } = p;
  const [a, b] = p.tests;
  s.source(requestId, ['lib.ts']);
  const draft = { requestId, tests: [
    { focus: a.focus, rows: [['Both call `twice` => `n * 2` gives 8.', [0, 1, 2], [1, 1, 2], ['lib.ts', 1]]] },
    { focus: b.focus, rows: [['Importing `twice` => exposes it.', [1, 1]]] },
  ] };
  const remaining = { tests: [{ focus: b.focus, lines: [[2, 2]], interactions: [[1, 'lib.ts']] }] };
  assert.deepEqual(s.inspect(draft), remaining);
  assert.deepEqual(await s.reviewer(requestId).inspect(draft), { ok: true, requestId, remaining });
  assert.equal(s.progress().calls, 0);
});
