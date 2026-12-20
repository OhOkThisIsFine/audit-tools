import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession, sourceFor } from '../src/coordinator/session.mjs';

const digest = packet => createHash('sha256').update(JSON.stringify(packet)).digest('hex');

test('manual lookup after next binds the role across a restart and never leaks to the checker', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'next lookup '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [{ path: 'a.js', text: 'const a = 1;' }, { path: 'b.js', text: 'const b = 1;' }];
  for (const journal of [null, join(dir, 'state')]) {
    let session = await openSession(journal, { task: 'Compare numbers', files });
    const first = session.next();
    assert.deepEqual(session.source(first.requestId, ['b.js']), [files[1]]);
    if (journal) session = await openSession(journal);
    assert.deepEqual(session.claim(1).requests, []);
    session.submit({ requestId: first.requestId, text: 'Both `a` and `b` => 1. [a.js:1] [b.js:1]' });
    assert.throws(() => session.source(first.requestId, ['b.js']), /manual request/);
    assert.deepEqual(session.report().calls[0].dispatch.consulted, ['b.js']);
    assert.deepEqual(session.next().files.map(f => f.path), ['a.js']);
  }
});

test('private views join both accounts only at assessment and preserve the frozen dispatch on replay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'review views '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'session');
  const files = [
    { path: 'a.js', text: 'export const one = 1;' },
    { path: 'lib/left.js', text: 'const first = 1;\r\nconst second = 2;' },
    { path: 'lib/right.js', text: '// inputs\nconst minimum = 1;' },
    { path: 'lib/unused.js', text: 'const zero = 0;' },
    { path: 'lib/withheld.js', text: 'const hidden = 1;' },
  ];
  const session = await openSession(dir, { task: 'Check one.', files });
  const [left, check] = session.claim(2).requests;
  const digests = [digest(left), digest(check)];
  assert.ok('catalog' in left);
  assert.deepEqual(left.catalog, { count: 5, directories: [['', 1], ['lib/', 4]] });
  assert.equal('directories' in left, false);
  assert.deepEqual(left.files, [{ index: 0, path: 'a.js', lines: 1, spans: [[1, 1, files[0].text]] }]);
  assert.deepEqual(check.files, left.files);
  assert.equal('available' in check, false);

  // JSON key order matters to both prefix matching and dispatch receipts.
  const { instructions, phase, requestId, ...shared } = left;
  const prefix = JSON.stringify(shared).slice(0, -1) + ',"instructions":';
  assert.ok(JSON.stringify(left).startsWith(prefix));
  assert.ok(JSON.stringify(check).startsWith(prefix));
  assert.notEqual(check.instructions, instructions);
  assert.notEqual(check.phase, phase);
  assert.notEqual(check.requestId, requestId);

  sourceFor(dir, left.requestId, ['lib/left.js', 'lib/unused.js']);
  const first = 'Exporting `one` => the same value as `first`. [a.js:1] [lib/left.js:1]';
  session.submit({ requestId: left.requestId, text: first });
  const resumed = await openSession(dir);
  const right = resumed.next(check.requestId);
  assert.equal(JSON.stringify(right), JSON.stringify(check));
  assert.equal('read' in right, false);
  assert.equal('check' in right, false);
  sourceFor(dir, check.requestId, ['lib/right.js']);
  const second = 'Reading `one` => matches `minimum`. [a.js:1] [lib/right.js:2]';
  resumed.submit({ requestId: right.requestId, text: second });

  const [view] = resumed.claim(1).requests;
  assert.ok('checklist' in view);
  digests.push(digest(view));
  assert.equal('catalog' in view, false);
  assert.deepEqual(view.read, [first]);
  assert.deepEqual(view.check, [second]);
  const source = JSON.stringify({ task: left.task, settings: left.settings, files: left.files });
  // The assessor can append supporting files after the identical focus.
  assert.ok(prefix.startsWith(source.slice(0, -2)));
  assert.ok(JSON.stringify(view).startsWith(source.slice(0, -2) + ','));
  assert.deepEqual(view.files, [
    left.files[0],
    { index: 1, path: 'lib/left.js', lines: 2, spans: [[1, 1, 'const first = 1;\r\n']] },
    { index: 2, path: 'lib/unused.js', lines: 1, spans: [] },
    { index: 3, path: 'lib/right.js', lines: 2, spans: [[2, 2, 'const minimum = 1;']] },
  ]);
  // A refused batch must not record the first path as expanded.
  assert.throws(() => sourceFor(dir, view.requestId, ['lib/right.js', 'lib/withheld.js']),
    /outside|exact paths|assessor/i);
  const marker = join(dir, 'sent-' + view.requestId + '.json');
  const saved = readFileSync(marker, 'utf8');
  const altered = JSON.parse(saved);
  altered.paths.push('lib/withheld.js');
  writeFileSync(marker, JSON.stringify(altered));
  assert.throws(() => sourceFor(dir, view.requestId, ['lib/withheld.js']), /Changed dispatch marker/);
  await assert.rejects(openSession(dir), /Changed dispatch marker/);
  writeFileSync(marker, saved);
  assert.deepEqual(sourceFor(dir, view.requestId, ['lib/left.js', 'lib/unused.js']), [files[1], files[3]]);
  const recovered = await openSession(dir);
  assert.equal(JSON.stringify(recovered.next(view.requestId)), JSON.stringify(view));
  recovered.submit({ requestId: view.requestId, leads: [], facts: [{
    read: 0, check: 0, conclusion: 'The exported constant => callers receive 1.',
    lines: view.lines, slots: [[0, view.checklist.count - 1]],
  }] });
  assert.throws(() => sourceFor(dir, view.requestId, ['lib/unused.js']), /outstanding/);
  const report = recovered.report();
  assert.deepEqual(report.calls.map(c => c.dispatch.packetDigest), digests);
  assert.deepEqual(report.calls.at(-1).dispatch.ranges, [
    { path: 'a.js', start: 1, end: 1 },
    { path: 'lib/right.js', start: 2, end: 2 },
    { path: 'lib/left.js', start: 1, end: 2 },
    { path: 'lib/unused.js', start: 1, end: 1 },
  ]);
  assert.deepEqual(report.coverage.module, { required: 5, checked: 1 });
  assert.deepEqual(report.coverage.line, { required: 7, checked: 1 });
  assert.deepEqual((await openSession(dir)).report(), report);
});
