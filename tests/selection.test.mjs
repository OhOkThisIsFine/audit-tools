import assert from 'node:assert/strict';
import test from 'node:test';
import { dependencyIndex, mergeRanges, selectSource } from '../src/coordinator/selection.mjs';

const path = 'lib/[id].ts';
const text = 'header\r\nouter\rinner\n\u2028call\u2029end\n// [a.*]\n';
const index = new Map([[path, text], ['Z', 'call\n// [a.*]'], ['empty', '']]);
const dependencies = {
  definitions: [
    ['outer', path, 2, 6], ['', path, 3, 4], ['outer', 'Z', 1, 1], ['outer', 'private', 1, 9],
  ],
  calls: [['go', path, 5, 5], ['go', 'private', 1, 1], ['go', 'Z', 1, 1], ['going', path, 3, 3]],
};
const parsed = dependencyIndex(() => dependencies);
const select = (...queries) => selectSource(index, parsed, queries);

test('line queries preserve exact boundaries, add clamped context and coalesce adjacent hits', () => {
  assert.deepEqual(select({ path, start: 4, end: 4 }), [{ path, start: 4, end: 4, text: '\u2028' }]);
  assert.deepEqual(select({ path, start: 5, end: 6, context: 1 }, { path, start: 1, end: 2, context: 1 }),
    [{ path, start: 1, end: 7, text }]);
  assert.deepEqual(select({ path, start: 4, end: 4, context: Number.MAX_SAFE_INTEGER }),
    [{ path, start: 1, end: 7, text }]);
  assert.throws(() => select({ path, start: 7, end: 8, context: 1 },
    { path: 'Z', enclosing: 1 }, { path: 'empty', enclosing: 1 }), {
    message: 'Line range outside frozen source "lib/[id].ts" (7 lines), requested 7-8\n' +
      'Line range outside frozen source "empty" (0 lines), requested 1-1',
  });
});

test('enclosing chooses innermost definitions including anonymous and tied spans, falling back to one line', () => {
  assert.deepEqual(select({ path, enclosing: 4 }), [{ path, start: 3, end: 4, text: 'inner\n\u2028' }]);
  assert.deepEqual(select({ path, enclosing: 7 }), [{ path, start: 7, end: 7, text: '// [a.*]\n' }]);
  const tied = { definitions: [...dependencies.definitions, ['second', path, 4, 5]] };
  assert.deepEqual(selectSource(index, dependencyIndex(() => tied), [{ path, enclosing: 4, context: 1 }]),
    [{ path, start: 2, end: 6, text: 'outer\rinner\n\u2028call\u2029end\n' }]);
});

test('exact definitions and calls stay within the request index and respect path filters', () => {
  const first = { path: 'Z', start: 1, end: 1, text: 'call\n' };
  assert.deepEqual(select({ symbol: 'outer' }), [first, { path, start: 2, end: 6, text: 'outer\rinner\n\u2028call\u2029end\n' }]);
  assert.deepEqual(select({ callers: 'go' }), [first, { path, start: 5, end: 5, text: 'call\u2029' }]);
  assert.deepEqual(select({ path: 'Z', symbol: 'outer' }, { path: 'Z', callers: 'go' }), [first]);
  assert.deepEqual(select({ symbol: 'out' }, { callers: 'Go' }, { find: 'CALL' }), []);
});

test('find is literal, includes comments and merges repeats across query kinds', () => {
  assert.deepEqual(select({ find: '[a.*]' }), [
    { path: 'Z', start: 2, end: 2, text: '// [a.*]' },
    { path, start: 7, end: 7, text: '// [a.*]\n' },
  ]);
  assert.deepEqual(select({ path, find: '//', context: 1 }, { path, callers: 'go' }, { path, find: 'call' }),
    [{ path, start: 5, end: 7, text: 'call\u2029end\n// [a.*]\n' }]);
});

test('malformed or inaccessible selections reject the whole batch', () => {
  for (const batch of [undefined, {}, [], [null], Array(1)]) {
    assert.throws(() => selectSource(index, dependencies, batch));
  }
  for (const bad of [1, 'Z', {}, [], { path }, { start: 1, end: 1 }, { path, start: 1 }, { path, end: 1 },
    { path, start: 0, end: 2 }, { path, start: 3, end: 2 }, { path, start: 1.1, end: 2 }, { path, start: 1, end: '2' },
    { path, enclosing: 8 }, { path, enclosing: '3' }, { path, enclosing: -1 }, { enclosing: 1 },
    { symbol: '' }, { symbol: 'outer', callers: 'go' }, { callers: 4 }, { callers: 'go', extra: false },
    { find: '' }, { find: 'a\n' }, { find: 'a\u2028b' }, { find: 'call', context: -1 }, { find: 'x', context: 0.5 },
    { path: 'private', callers: 'go' }, { path: 'private', find: 'outer' }, { path: 'z', symbol: 'outer' },
    { path: 'private', enclosing: 3 }, { path: 'private', start: 1, end: 1 }, { path: null, find: 'x' }]) {
    assert.throws(() => select({ path, enclosing: 3 }, bad), JSON.stringify(bad));
  }
});

test('merging validated ranges drops text and does not mutate or reorder inputs', () => {
  const rows = [
    { path, start: 6, end: 7 }, { path, start: 1, end: 3, text: 'raw' },
    { path: 'empty', start: 0, end: 0 }, { path, start: 2, end: 4 }, { path, start: 2, end: 2 },
  ];
  const before = structuredClone(rows);
  assert.deepEqual(mergeRanges(rows), [
    { path: 'empty', start: 0, end: 0 }, { path, start: 1, end: 4 }, { path, start: 6, end: 7 },
  ]);
  assert.deepEqual(rows, before);
});
