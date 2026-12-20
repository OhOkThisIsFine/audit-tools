import assert from 'node:assert/strict';
import test from 'node:test';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { ranges } from '../src/coordinator/evidence.mjs';
import { exchange } from '../src/coordinator/host.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const start = files => openSession(null, { task: 'Check the behavior of each file.', files });
const fact = (index, conclusion) => ({ read: index, check: index, conclusion });

function pair(session, read, check = read, lookup = []) {
  for (const { phase, requestId } of session.claim(2).requests) {
    if (lookup.length) session.source(requestId, lookup);
    session.submit({ requestId, ...(phase === 'read' ? read : check) });
  }
  return session.claim(1).requests[0];
}

function omit(packet, kind) {
  const entries = expandChecklist(packet.checklist);
  const [slot] = entries.find(([, type]) => type === kind);
  const slots = ranges(entries.map(([i]) => i).filter(i => i !== slot));
  return { slots, missing: [[slot, slot]] };
}

test('the preview groups disjoint omissions by eligible fact indexes without changing the draft or granting credit', async () => {
  const s = await start([{ path: 'a.js', text: '// begin\n// a\n// middle\n// b\n// end\n// c\n// d\n// e' }]);
  const { requestId } = pair(s, { text: [
    'From `begin` => the whole file is comments. [a.js:1-8]',
    'At `middle` => no code runs. [a.js:3-5]',
    'After `end` => still no code runs. [a.js:5-8]',
  ].join('\n\n') });
  const draft = { requestId, leads: [], facts: [
    { ...fact(2, 'Final block => no effect.'), lines: [[7, 7]] },
    { ...fact(0, 'Import => no effect.'), lines: [[4, 4]] },
    fact(1, 'Middle block => no effect.'),
  ] };
  const original = structuredClone(draft);
  const before = s.report();
  const remaining = {
    lines: [[1, 3], [5, 6], [8, 8]], slots: [[0, 0]],
    candidates: [
      { facts: [1], lines: [[1, 2]] },
      { facts: [1, 2], lines: [[3, 3]] },
      { facts: [0, 1, 2], lines: [[5, 5]], slots: [[0, 0]] },
      { facts: [0, 1], lines: [[6, 6], [8, 8]] },
    ],
  };
  assert.deepEqual(s.inspect(draft), remaining);
  const expected = { ok: true, requestId, remaining };
  assert.deepEqual(await s.reviewer(requestId).inspect(draft), expected);
  assert.deepEqual(exchange(s, 1, { op: 'validate', value: draft }), expected);
  assert.deepEqual(draft, original);
  assert.deepEqual(s.report(), before);
  s.submit(draft);
  assert.equal(s.progress().coverage.line.checked, 2);
  assert.equal(s.progress().coverage.module.checked, 0);
});

test('a shared declaration does not supply the missing body of a function', async () => {
  const s = await start([{ path: 'rule.py', text: 'def add(n):\n    return n + 1' }]);
  const full = 'For each n => `add` returns n plus one. [rule.py:1-2]';
  const header = 'Import => defines `add`. [rule.py:1]';
  const p = pair(s, { text: full + '\n\n' + full }, { text: header + '\n\n' + full });
  const { slots, missing } = omit(p, 'function');
  const draft = { requestId: p.requestId, leads: [], facts: [
    fact(0, 'Import => the function exists.'),
    { ...fact(1, 'Any n => n plus one.'), lines: p.lines, slots },
  ] };
  assert.deepEqual(s.inspect(draft), { lines: [], slots: missing, candidates: [{ facts: [1], slots: missing }] });
});

test('a residual preview uses the original sparse line numbers and the new local checklist', async () => {
  const s = await start([{ path: 'rule.js', text: '// constant\n// no arguments\nfunction two() { return 2; }' }]);
  const p = pair(s, { text: 'Calling `two` => returns 2. [rule.js:1-3]' });
  const { slots } = omit(p, 'function');
  const result = fact(0, 'Call => returns two.');
  s.submit({ requestId: p.requestId, leads: [], facts: [{ ...result, lines: [[2, 2]], slots }] });
  const { requestId } = pair(s, { text: 'The `constant` function `two` => returns 2. [rule.js:1] [rule.js:3]' });
  const lines = [[1, 1], [3, 3]];
  assert.deepEqual(s.inspect({ requestId, leads: [], facts: [result] }), {
    lines, slots: [[0, 0]], candidates: [{ facts: [0], lines, slots: [[0, 0]] }],
  });
});

test('an interaction needs the use line and shared source terms from both files', async () => {
  const s = await start([
    { path: 'caller.py', text: 'from rule import add\nresult = add(1)' },
    { path: 'rule.py', text: 'def add(n):\n    return n + 1' },
  ]);
  const account = target => ({ text: [
    'Calling `add` => stores the result. [caller.py:1-2]',
    'Calling `add` with 1 => stores 2. [caller.py:2] [rule.py:1-2]',
    'Importing `from rule` => brings in the operation. [caller.py:1] ' + target,
    'Importing `add` => makes the function available. [caller.py:1] [rule.py:1]',
  ].join('\n\n') });
  const p = pair(s, account('`n + 1` [rule.py:1-2]'), account('`add` [rule.py:1]'), ['rule.py']);
  const { slots, missing } = omit(p, 'interaction');
  const draft = { requestId: p.requestId, leads: [], facts: [
    { ...fact(0, 'Call => the result is saved.'), lines: p.lines, slots },
    fact(1, 'Calling with one => stores two.'),
    fact(2, 'Import => loads the operation.'),
    fact(3, 'Import => loads add from rule.'),
  ] };
  assert.deepEqual(s.inspect(draft), { lines: [], slots: missing, candidates: [{ facts: [3], slots: missing }] });
});

test('unselected facts lacking shared terms, a calculation or consistent results offer no candidates', async () => {
  const s = await start([{ path: 'a.js', text: '// alpha\n// beta' }]);
  const account = (part, result) => ({ text: [
    part, 'Reading `beta` => no effect. [a.js:2]', 'Value of `beta` => ' + result + '. [a.js:2]',
  ].join('\n\n') });
  const { requestId } = pair(s, account('`alpha` => comment. [a.js:1-2]', 1), account('`beta` => comment. [a.js:2]', 2));
  const draft = { requestId, leads: [], facts: [
    fact(0, 'Import => no effect.'), fact(1, 'Just a comment.'), fact(2, 'Reading => one.'),
  ] };
  assert.deepEqual(s.inspect(draft), { lines: [[1, 2]], slots: [[0, 0]] });
  for (const i of draft.facts.keys()) {
    const facts = draft.facts.map((f, j) => i === j ? { ...f, lines: [[2, 2]] } : f);
    assert.throws(() => s.inspect({ ...draft, facts }), /source term|case => effect|Conflicting/);
  }
});

test('an unknown structure stays omitted even when both readers cite the full file', async () => {
  const s = await start([{ path: 'rule.unknown', text: 'increment' }]);
  const { requestId } = pair(s, {
    text: 'Input contains `increment` => meaning unspecified. [rule.unknown:1]',
    structure: { kind: 'unknown', basis: 'No language specified.', units: [] },
  });
  const draft = { requestId, leads: [], facts: [fact(0, 'Read => one token.')] };
  assert.deepEqual(s.inspect(draft), {
    lines: [[1, 1]], slots: [[0, 1]], candidates: [{ facts: [0], lines: [[1, 1]], slots: [[0, 0]] }],
  });
});

test('an assigned case paragraph cannot claim the accompanying source inventory', async () => {
  const s = await start([{ path: 'a.js', text: '// first' }, { path: 'b.js', text: '// second' }]);
  const initial = pair(s, { text: 'Loading `first` => nothing runs. [a.js:1]' });
  s.submit({ requestId: initial.requestId, facts: [
    { ...fact(0, 'Load => no effect.'), lines: initial.lines, slots: [[0, 0]] },
  ], leads: [{ cases: ['What happens if b.js loads twice?'], paths: ['b.js'] }] });
  const p = pair(s, { text: 'Loading `second` => nothing runs. [b.js:1]\n\n' +
    'Loading `second` twice => still nothing runs. [b.js:1]', caseParagraphs: [1] });
  assert.equal(p.alongside, true);
  const facts = [{ ...fact(1, 'Load twice => no effect.'), answers: true, impact: 'holds' },
    fact(0, 'Load => no effect.')];
  assert.deepEqual(s.inspect({ requestId: p.requestId, facts, leads: [] }), {
    lines: p.lines, slots: [[0, 0]], candidates: [{ facts: [1], lines: p.lines, slots: [[0, 0]] }],
  });
});
