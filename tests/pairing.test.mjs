import assert from 'node:assert/strict';
import test from 'node:test';
import { citationPairs } from '../src/coordinator/pairing.mjs';
import { openSession } from '../src/coordinator/session.mjs';

test('reader requests never consult either account', () => {
  for (const phase of ['read', 'check']) {
    assert.deepEqual(citationPairs({
      phase,
      get read() { return assert.fail('accessed read'); },
      get check() { return assert.fail('accessed check'); },
    }), []);
  }
});

test('candidate order favors distinct shared paths, with stable ties and no duplicate pairs', () => {
  const packet = {
    phase: 'assess',
    read: ['[a:3-7] [routes/[id]/b:4]', '[a:3-4]', '[routes/[id]/b:4] [a:7]'],
    check: ['[a:1-7] [a:3] [a:3]', '[a:4-9] [routes/[id]/b:4-5]', '[a:1-7] [routes/[id]/b:4]'],
  };
  const original = structuredClone(packet);
  const expected = [[[0, 2], [1, 2, 0]], [[1], [0, 1, 2]]];
  assert.deepEqual(citationPairs(packet), expected);
  assert.deepEqual(citationPairs(packet), expected);
  assert.deepEqual(packet, original);
});

test('intersections include empty files and endpoints, and exclude adjacent or differently named sources', () => {
  const packet = {
    phase: 'assess',
    read: ['[a:3-7]', '[empty:0]', '[unused:1]', ' Open: [a:4]'],
    check: ['[a:1-2]', '[a:1-3]', '[A:4]', '[empty:0]', '[a:7-8]', 'Open: [a:3]', '[a:8]'],
  };
  assert.deepEqual(citationPairs(packet), [[[0], [1, 4]], [[1], [3]]]);
});

test('assigned cases never mix with other cases or free observations despite identical citations', () => {
  assert.deepEqual(citationPairs({
    phase: 'assess',
    read: ['[a:1]', '[a:1]', '[a:1]', '[a:1]', '[a:1]'],
    check: ['[a:1]', '[a:1]', '[a:1]', '[a:1]', 'Open: [a:1]'],
    caseParagraphs: { read: [3, 2, 0, null, 4], check: [1, 3, null, 0, 4] },
  }), [[[1], [2]], [[2], [3]], [[3], [1]]]);
});

test('many paragraphs citing a wide interval share one candidate list without expanding lines', () => {
  const read = Array.from({ length: 100 }, (_, i) => 'Case ' + i + ' [large:1-' + Number.MAX_SAFE_INTEGER + ']');
  const indexes = [...read.keys()];
  assert.deepEqual(citationPairs({ phase: 'assess', read, check: read }), [[indexes, indexes]]);
});

test('overlap alone grants no credit for a one-sided citation', async () => {
  const session = await openSession(null, {
    task: 'Check the constants.',
    files: [{ path: 'a.js', text: 'const x = 1;\nconst y = 2;' }],
  });
  for (const text of ['Reading `x` => 1. [a.js:1-2]', 'Reading `x` => 1. [a.js:1]']) {
    session.submit({ requestId: session.next().requestId, text });
  }
  const packet = session.next();
  assert.deepEqual(citationPairs(packet), [[[0], [0]]]);
  const fact = { read: 0, check: 0, conclusion: 'Read x => 1.', lines: [[1, 2]] };
  assert.throws(() => session.submit({ requestId: packet.requestId, facts: [fact], leads: [] }),
    /Line outside common evidence/);
  assert.equal(session.report().coverage.line.checked, 0);
  assert.equal(session.next().requestId, packet.requestId);
});
