import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession, sourceFor } from '../src/coordinator/session.mjs';
import { reviewerView } from '../src/coordinator/view.mjs';

const digest = packet => createHash('sha256').update(JSON.stringify(packet)).digest('hex');

test('private views join both accounts only at assessment and preserve the frozen dispatch on replay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'review views '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'session');
  const files = [
    { path: 'a.js', text: 'export const one = 1;' },
    { path: 'lib/left.js', text: 'const first = 1;\r\nconst second = 2;' },
    { path: 'lib/right.js', text: '// inputs\nconst minimum = 1;' },
    { path: 'lib/unused.js', text: 'const zero = 0;' },
  ];
  const session = await openSession(dir, { task: 'Check one.', files });
  const [read, check] = session.claim(2).requests;
  const digests = [digest(read), digest(check)];
  const left = reviewerView(read);
  assert.deepEqual(left.directories, [['lib/', ['left.js', 'right.js', 'unused.js']]]);
  assert.deepEqual(left.files, [{ index: 0, path: 'a.js', lines: 1, spans: [[1, 1, files[0].text]] }]);
  const before = reviewerView(check);
  assert.deepEqual(before.files, left.files);
  assert.equal('available' in before, false);
  assert.throws(() => reviewerView(check, ['1']));

  sourceFor(dir, read.requestId, ['lib/left.js', 'lib/unused.js']);
  const first = 'Exporting `one` => the same value as `first`. [a.js:1] [lib/left.js:1]';
  session.submit({ requestId: left.requestId, text: first });
  const resumed = await openSession(dir);
  const right = reviewerView(resumed.next(check.requestId));
  assert.deepEqual(right, before);
  assert.equal('read' in right, false);
  assert.equal('check' in right, false);
  sourceFor(dir, check.requestId, ['lib/right.js']);
  const second = 'Reading `one` => matches `minimum`. [a.js:1] [lib/right.js:2]';
  resumed.submit({ requestId: right.requestId, text: second });

  const [packet] = resumed.claim(1).requests;
  assert.ok('units' in packet);
  digests.push(digest(packet));
  const view = reviewerView(packet);
  assert.equal('directories' in view, false);
  assert.deepEqual(view.read, [first]);
  assert.deepEqual(view.check, [second]);
  assert.deepEqual(view.files, [
    left.files[0],
    { index: 1, path: 'lib/left.js', lines: 2, spans: [[1, 1, 'const first = 1;\r\n']] },
    { index: 2, path: 'lib/unused.js', lines: 1, spans: [] },
    { index: 3, path: 'lib/right.js', lines: 2, spans: [[2, 2, 'const minimum = 1;']] },
  ]);
  assert.deepEqual(reviewerView(packet, ['1:2-2', '2']), {
    requestId: packet.requestId, files: [
      { index: 1, path: 'lib/left.js', lines: 2, spans: [[2, 2, 'const second = 2;']] },
      { index: 2, path: 'lib/unused.js', lines: 1, spans: [[1, 1, files[3].text]] },
    ],
  });
  assert.deepEqual([read, check, packet].map(digest), digests);
  assert.deepEqual(view.units, packet.units);
  resumed.submit({ requestId: view.requestId, leads: [], facts: [{
    read: 0, check: 0, conclusion: 'The exported constant => callers receive 1.',
    lines: view.lines, slots: [[0, view.units.length - 1]],
  }] });
  const report = resumed.report();
  assert.deepEqual(report.calls.map(c => c.dispatch.packetDigest), digests);
  assert.deepEqual(report.coverage.module, { required: 4, checked: 1 });
  assert.deepEqual(report.coverage.line, { required: 6, checked: 1 });
  assert.deepEqual((await openSession(dir)).report(), report);
});
