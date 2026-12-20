import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const file = { path: 'add.js', text: 'const plus = (a, b) =>\n  a + b;' };
const input = { task: 'Check the sum.', files: [file] };
const valid = 'With 1 and 2 => `a + b` returns 3. [add.js:1-2]';

test('a rejected paragraph stays with the original reader across restart and costs no follow-up', async t => {
  const root = mkdtempSync(join(tmpdir(), 'reader-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  const session = await openSession(dir, input);
  const [read, check] = session.claim(2).requests;
  session.submit({ requestId: check.requestId, text: valid });
  const before = session.report();
  for (const { bad, reason } of [
    { bad: 'Reviewed. [add.js:2]', reason: /paragraph 1.*case => effect/ },
    { bad: 'Checked `(a, b) =>` in the declaration. [add.js:1-2]', reason: /paragraph 1.*case => effect/ },
    { bad: 'For `plus` => [add.js:1]', reason: /paragraph 1.*case => effect/ },
    { bad: 'For 1 and 2 => the sum is 3. [add.js:2]', reason: /paragraph 1.*source term.*add.js/ },
    { bad: 'Calling `plus` => the sum is 3. [add.js:2]', reason: /paragraph 1.*source term.*add.js/ },
    { bad: 'Calling `plus` => the sum is 3.', reason: /paragraph 1.*Cite/ },
  ]) {
    assert.throws(() => session.submit({ requestId: read.requestId, text: valid + '\r\n \r\n' + bad }), reason);
    assert.deepEqual(session.report(), before);
  }
  assert.throws(() => session.submit({ requestId: read.requestId,
    text: 'Reviewed `plus`. [add.js:1]\n\nFor 1 and 2 => 3. [add.js:2]',
  }), /paragraph 0.*case => effect.*\nReader paragraph 1.*source term/);
  const resumed = await openSession(dir);
  assert.deepEqual(resumed.next(read.requestId), read);
  resumed.submit({ requestId: read.requestId, text: 'Calling `plus` on 1 and 2 → 3. [add.js:1-2]' });
  const packet = resumed.next();
  assert.ok(packet.phase === 'assess' && 'checklist' in packet);
  resumed.submit({ requestId: packet.requestId, leads: [], facts: [{
    read: 0, check: 0, lines: packet.lines, slots: [[0, packet.checklist.count - 1]], conclusion: '1 plus 2 => 3.',
  }] });
  const report = resumed.report();
  assert.equal(report.complete, true);
  assert.deepEqual(report.leads, []);
  assert.deepEqual(report.calls.map(c => c.phase), ['check', 'read', 'assess']);
  assert.deepEqual((await openSession(dir)).report(), report);
});

test('a reader needs a term per nonblank cited file and can cite blank text without a term', async () => {
  const session = await openSession(null, { ...input, files: [
    file, { path: 'other', text: 'sum' }, { path: 'blank', text: '   \n``' }, { path: 'empty', text: '' },
  ] });
  session.submit({ requestId: session.next().requestId, need: ['other', 'blank', 'empty'] });
  const { requestId } = session.next();
  const text = valid + ' [other:1] [blank:1-2] [empty:0]';
  assert.throws(() => session.submit({ requestId, text }), /paragraph 0.*source term.*other/);
  session.submit({ requestId, text: text + ' This matches `sum`.\n\nBlank file => no effects. [empty:0]' });
  assert.equal(session.next().phase, 'check');
});

test('an explicitly open observation remains uncreditable even when its formatting is valid', async () => {
  const session = await openSession(null, input);
  const { requestId } = session.next();
  assert.throws(() => session.submit({ requestId, text: 'Open: [add.js:2]' }), /without analysis/);
  session.submit({ requestId, text: 'Open: ' + valid });
  session.submit({ requestId: session.next().requestId, text: valid });
  assert.throws(() => session.submit({ requestId: session.next().requestId, leads: [], facts: [{
    read: 0, check: 0, lines: [[1, 2]], conclusion: '1 plus 2 => 3.',
  }] }), /open observation/i);
  assert.equal(session.report().coverage.line.checked, 0);
});

test('an invalid automatic reader attempt retains its usage and leaves the assignment open', async () => {
  const session = await openSession(null, input);
  const report = await session.run(({ requestId }) => ({
    requestId, text: 'Reviewed. [add.js:2]', usage: { inputTokens: 10 },
  }), 1);
  assert.match(report.calls[0].error, /paragraph 0.*case => effect/);
  assert.equal(report.metering.usage.inputTokens, 10);
  assert.equal(session.next().phase, 'read');
  assert.deepEqual(report.leads, []);
});
