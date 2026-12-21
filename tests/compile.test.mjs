import assert from 'node:assert/strict';
import test from 'node:test';
import { compileGuide, compileReply } from '../src/coordinator/compile.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const requestId = 'active';
const reader = { requestId, phase: 'read', files: [
  { index: 0, path: 'lib/[id].js' }, { index: 1, path: 'empty' },
] };
const assessor = { requestId, phase: 'assess' };
const prose = 'Input 1 => `step` returns 2.';
const fact = [0, 1, 'Input 1 => 2.'];

test('canonical replies pass through untouched and rows cannot override another reply form', () => {
  for (const field of ['text', 'facts', 'ask', 'need', 'error']) {
    const reply = { requestId, [field]: field === 'facts' ? [] : 'value' };
    assert.equal(compileReply(reader, reply), reply);
    assert.throws(() => compileReply(reader, { ...reply, rows: [[prose, [0, 1]]] }), /mix/);
  }
  assert.throws(() => compileReply(reader, { requestId: 'other', rows: [[prose, [0, 1]]] }), /matching/);
  assert.equal(compileGuide('read'), compileGuide('check'));
  assert.match(compileGuide('read'), /rows replace text/);
  assert.match(compileGuide('assess'), /rows replace facts/);
});

test('one reader row gives one paragraph with exact indexed and lookup citations in order', () => {
  const fields = { requestId, usage: { inputTokens: 12 }, caseParagraphs: [1, 0],
    leads: [{ cases: ['Does it wrap?'] }], extraUnits: [['expression', 4, 4, 'increment']] };
  const draft = { ...fields, rows: [
    [prose, [0, 1, 4], ['test/example.js', 8]],
    ['An empty file => no statements.', [1, 0]],
    ['Open: Is the value bounded?'],
  ] };
  const original = structuredClone(draft);
  for (const phase of ['read', 'check']) {
    assert.deepEqual(compileReply({ ...reader, phase }, draft), { ...fields,
      text: prose + ' [lib/[id].js:1-4] [test/example.js:8]\n\n' +
        'An empty file => no statements. [empty:0]\n\nOpen: Is the value bounded?' });
  }
  assert.deepEqual(draft, original);
});

test('reader tuples reject missing, ambiguous and malformed coordinates at the offending row', () => {
  for (const row of [
    null, [], [prose], [' ', [0, 1]], [prose + '\n \nsecond paragraph', [0, 1]],
    [prose + ' [inside:1]', [0, 1]], [prose, 'not a tuple'], [prose, [0]], [prose, [0, 1, 2, 3]],
    [prose, [2, 1]], [prose, [-1, 2]], [prose, [false, 2]], [prose, ['a:1] [b', 3]],
    [prose, [0, 2, 1]], [prose, [0, 0, 1]], [prose, [0, 1.5]], [prose, [0, Number.MAX_SAFE_INTEGER + 1]],
  ]) assert.throws(() => compileReply(reader, { requestId, rows: [[prose, [0, 1]], row] }), /Row 1/);
  for (const rows of [[], null, {}]) assert.throws(() => compileReply(reader, { requestId, rows }), /row/);
});

test('facts merge adjacent explicit selections without filling gaps or inventing answers', () => {
  const fields = { requestId, leads: [], usage: { outputTokens: 15 } };
  const verdict = { answers: 0, impact: { reopen: [1] }, finding: 'Wrong output.' };
  const draft = { ...fields, rows: [
    [...fact, [1, 4, [5, 7]], [0, [1, 2], 5], 'Incorrect increment.'],
    [...fact, [[1, 4]], [], { resolves: [2] }],
    [...fact, [], [], verdict],
    fact,
  ] };
  const original = structuredClone(draft);
  const base = { read: 0, check: 1, conclusion: fact[2] };
  assert.deepEqual(compileReply(assessor, draft), { ...fields, facts: [
    { ...base, lines: [[1, 1], [4, 7]], slots: [[0, 2], [5, 5]], finding: 'Incorrect increment.' },
    { ...base, lines: [[1, 4]], slots: [], resolves: [2] },
    { ...base, lines: [], slots: [], ...verdict },
    base,
  ] });
  assert.deepEqual(draft, original);
  assert.deepEqual(compileReply(assessor, { ...fields, rows: [] }), { ...fields, facts: [] });
});

test('malformed selections and conflicting fact details cannot silently change credit', () => {
  for (const row of [
    null, [0, 0], [0, 1, ''], [0, -1, 'Invalid'], [0.5, 1, 'Invalid'],
    [...fact, null], [...fact, [0]], [...fact, [[1]]], [...fact, [[1, 2, 3]]],
    [...fact, [2, 1]], [...fact, [[2, 4], 4]], [...fact, [], [0, 0]], [...fact, [], [[2, 1]]],
    [...fact, [], [], ''], [...fact, [], [], null], [...fact, [], [], { read: 2 }],
    [...fact, [], [], { slots: [[0, 1]] }], [...fact, [], [], { findng: 'Wrong output.' }],
    [...fact, [], [], 'Finding', true],
  ]) assert.throws(() => compileReply(assessor, { requestId, rows: [row], leads: [] }), /Row 0/);
});

test('compiled replies still require delivered evidence, shared lines and explicit credit', async () => {
  const s = await openSession(null, { task: 'Check step.', files: [
    { path: 'lib.js', text: 'const step = x => x + 1;\nstep(1);' },
  ] });
  const [left, right] = s.claim(2).requests;
  const reply = (packet, row) => compileReply(packet, { requestId: packet.requestId, rows: [row] });
  assert.throws(() => s.validate(reply(left, [prose, ['not-delivered.js', 1]])), /outside delivered/);
  assert.throws(() => s.validate(reply(left, ['Input 1 => 2.', [0, 1]])), /source term/);
  s.submit(reply(left, [prose, [0, 1, 2]]));
  s.submit(reply(right, [prose, [0, 1]]));
  const [packet] = s.claim(1).requests;
  const assess = lines => compileReply(packet, { requestId: packet.requestId,
    rows: [[0, 0, 'Input 1 => 2.', lines]], leads: [] });
  assert.throws(() => s.validate(assess([[1, 2]])), /outside common/);
  assert.equal(s.validate(assess([1])), true);
  assert.equal(s.report().coverage.line.checked, 0);
  s.submit(assess([1]));
  assert.equal(s.report().coverage.line.checked, 1);
  assert.equal(s.report().coverage.module.checked, 0);
});
