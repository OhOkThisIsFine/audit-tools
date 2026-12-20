import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceWindows } from '../src/coordinator/windows.mjs';

const files = [
  { path: 'focus', text: 'all\r\nfocus\n' },
  { path: 'lib/[id]:helper', text: 'a\rb\nc\r\n\u2028e\u2029f\ng\nlast' },
  { path: 'other', text: 'unquoted\ncontext' },
  { path: 'empty', text: '' },
];
const packet = {
  phase: 'assess', focus: 'focus', files,
  read: ['First [focus:1] [lib/[id]:helper:3-5] [empty:0]', 'Open: why? [lib/[id]:helper:8]'],
  check: ['Other [lib/[id]:helper:7] [lib/[id]:helper:2-3] [lib/[id]:helper:3]'],
};

test('assessors see both accounts’ citations merged in original coordinates, preserving every line ending', () => {
  const before = structuredClone(packet);
  assert.deepEqual(sourceWindows(packet), [
    { index: 0, path: 'focus', lines: 2, spans: [[1, 2, files[0].text]] },
    { index: 1, path: files[1].path, lines: 8, spans: [[2, 5, 'b\nc\r\n\u2028e\u2029'], [7, 8, 'g\nlast']] },
    { index: 2, path: 'other', lines: 2, spans: [] },
    { index: 3, path: 'empty', lines: 0, spans: [] },
  ]);
  assert.deepEqual(packet, before);
});

test('readers receive whole files and assessors retain all assigned and raised paths', () => {
  const full = [[[1, 2, files[0].text]], [[1, 8, files[1].text]], [[1, 2, files[2].text]], []];
  for (const phase of ['read', 'check']) {
    assert.deepEqual(sourceWindows({ phase, files }).map(w => w.spans), full);
  }
  assert.deepEqual(sourceWindows({
    ...packet, assigned: [files[1].path], raisedPaths: [['focus'], ['other', 'empty']],
  }).map(w => w.spans), full);
});

test('excerpt-only citations stay with the excerpt and do not expose a new file', () => {
  const residual = { ...packet, focus: 'original', excerpts: [{ path: 'original', start: 9, end: 9, text: 'foo' }],
    read: ['[original:9]'], check: ['[original:9]'] };
  const sources = sourceWindows(residual);
  assert.deepEqual(sources.map(file => file.path), files.map(file => file.path));
  assert.ok(sources.every(file => !file.spans.length));
});

test('selected windows batch whole files and adjacent or overlapping lines without repeats', () => {
  assert.deepEqual(sourceWindows(packet, ['3', '2:2', '2', '1:6', '1:1-2', '1:2-3', '1:4', '1:6']), [
    { index: 1, path: files[1].path, lines: 8, spans: [[1, 4, 'a\rb\nc\r\n\u2028'], [6, 6, 'f\n']] },
    { index: 2, path: 'other', lines: 2, spans: [[1, 2, files[2].text]] },
    { index: 3, path: 'empty', lines: 0, spans: [] },
  ]);
  assert.deepEqual(sourceWindows(packet, ['0:2'])[0].spans, [[2, 2, 'focus\n']]);
});

test('bad selections fail together even alongside a valid whole file', () => {
  for (const value of ['', '00', ' 1', '1\n', '-1', '1.0', '1e0', '+1', '2:', '2:0', '2:1-', '2:02',
    '2:2-1', '2:3', '0:3', '3:1', '4', '9007199254740993', '1:1-9007199254740993', 'other', 0, null]) {
    assert.throws(() => sourceWindows(packet, ['2', value]), /Expected INDEX|outside packet/);
  }
  for (const citation of ['[focus:0]', '[focus:2-1]', '[focus:3]', '[empty:1]', '[other:3]']) {
    assert.throws(() => sourceWindows({ ...packet, read: [citation] }), /Line range outside packet/);
  }
});
