import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession, sourceFor } from '../src/coordinator/session.mjs';

const path = 'lib.js';
const body = 'function inc(x) {\r\n  return x + 1;\r\n}\r\n';
const files = [
  { path: 'a.js', text: 'inc(1);' },
  { path, text: '// before\r\n' + body + '// after' },
  { path: 'other.js', text: 'function other() { return inc(0); }' },
];
const input = { task: 'Compare increments.', files };
const line = n => ({ path, start: n, end: n });
const range = { path, start: 2, end: 4 };
const text = 'Calling `inc` with 1 => 2 from `x + 1`. [a.js:1] [lib.js:2-4]';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'private excerpts '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'session');
}

test('only continuous private evidence supports a citation, including after restart and assessment', async t => {
  const dir = workspace(t);
  const session = await openSession(dir, input);
  const [first, second] = session.claim(2).requests;
  const { requestId } = first;
  session.source(requestId, [line(2)]);
  sourceFor(dir, requestId, [line(4)]);
  const replay = await openSession(dir);
  assert.throws(() => replay.submit({ requestId, text }), /outside delivered/);
  assert.deepEqual(sourceFor(dir, requestId, [line(3)]), [{ ...line(3), text: '  return x + 1;\r\n' }]);
  replay.submit({ requestId, text });
  assert.deepEqual(replay.report().calls[0].dispatch.selected, [range]);
  assert.deepEqual(replay.next(second.requestId), second);
  assert.throws(() => replay.submit({ requestId: second.requestId, text }), /outside delivered/);
  assert.deepEqual(replay.source(second.requestId, [{ symbol: 'inc' }]), [{ ...range, text: body }]);
  replay.submit({ requestId: second.requestId, text });
  const [judge] = replay.claim(1).requests;
  assert.deepEqual(judge.files[1].spans, [[2, 4, body]]);
  const lookup = queries => sourceFor(dir, judge.requestId, queries);
  assert.deepEqual(lookup([{ symbol: 'other' }]), []);
  assert.deepEqual(lookup([{ callers: 'inc' }]), [{ ...files[0], start: 1, end: 1 }]);
  assert.deepEqual(lookup([line(1)]), [{ ...line(1), text: '// before\r\n' }]);
  replay.submit({ requestId: judge.requestId, error: 'retry' });
  assert.throws(() => lookup([line(5)]), /outstanding/);
  const report = replay.report();
  assert.deepEqual(report.calls.at(-1).dispatch.ranges, [
    { path: 'a.js', start: 1, end: 1 }, { path, start: 1, end: 4 },
  ]);
  assert.equal(report.coverage.line.checked, 0);
  assert.deepEqual((await openSession(dir)).report(), report);
});

test('clarification and need preserve only the original reader’s private slices', async t => {
  const dir = workspace(t);
  const s = await openSession(dir, input);
  const [reader, checker] = s.claim(2).requests;
  const { requestId } = reader;
  s.source(requestId, [{ path, enclosing: 3 }]);
  s.submit({ requestId, ask: 'Which units does inc accept?' });
  s.answer({ requestId, answer: 'Whole numbers.' });
  const resumed = await openSession(dir);
  const [again] = resumed.claim(2).requests;
  assert.deepEqual(again.excerpts, [{ ...range, text: body }]);
  resumed.submit({ requestId: again.requestId, need: ['other.js'] });
  const [latest] = resumed.claim(2).requests;
  assert.deepEqual(latest.excerpts, again.excerpts);
  assert.deepEqual(latest.files.map(f => f.path), ['a.js', 'other.js']);
  assert.throws(() => resumed.submit({ requestId: latest.requestId, text: text.replace('2-4', '1-4') }), /outside/);
  resumed.submit({ requestId: latest.requestId, text });
  assert.deepEqual(resumed.next(checker.requestId), checker);
  assert.deepEqual((await openSession(dir)).report(), resumed.report());
});

test('index integrity is checked lazily and a failed batch records no delivery', async t => {
  const dir = workspace(t);
  const s = await openSession(dir, input);
  const [{ requestId }] = s.claim(1).requests;
  writeFileSync(join(dir, 'dependencies.json'), '{}');
  const lookup = queries => sourceFor(dir, requestId, queries);
  assert.throws(() => lookup([line(2), { symbol: 'inc' }]), /Changed dependency index/);
  const resumed = await openSession(dir);
  assert.throws(() => resumed.source(requestId, [{ callers: 'inc' }]), /Changed dependency index/);
  assert.deepEqual(lookup([{ find: 'x + 1' }]), [{ ...line(3), text: '  return x + 1;\r\n' }]);
  assert.deepEqual(resumed.source(requestId, [line(4)]), [{ ...line(4), text: '}\r\n' }]);
  assert.throws(() => resumed.submit({ requestId, text }), /outside/);
  assert.deepEqual(lookup([path]), [files[1]]);
  resumed.submit({ requestId, text });
  assert.deepEqual(resumed.report().calls[0].dispatch.ranges, [
    { path: 'a.js', start: 1, end: 1 }, { path, start: 1, end: 5 },
  ]);
});

test('skipped files remain searchable without adding them to the parser or coverage ledger', async () => {
  const s = await openSession(null, { ...input, settings: { activeOnly: true, retiredPaths: ['other.js'] } });
  const { requestId } = s.next();
  assert.deepEqual(s.source(requestId, [{ symbol: 'other' }]), []);
  assert.deepEqual(s.source(requestId, [{ find: 'other' }]), [{ ...files[2], start: 1, end: 1 }]);
  assert.equal(s.report().coverage.module.required, 2);
});
