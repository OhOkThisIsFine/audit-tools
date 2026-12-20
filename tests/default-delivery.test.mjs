import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';
import { createReviewer } from '../src/coordinator/reviewer.mjs';
import { nodeWorker } from '../src/coordinator/worker.mjs';

const files = [
  { path: 'a.js', text: 'export const one = 1;\n' },
  { path: 'lib/b.js', text: '// surrounding context\r\nexport const one = 1;\r\n' },
  { path: 'lib/c.js', text: 'export const one = 1;' },
];

// Exercise the same transcript in process and over the worker's private IPC channel.
async function review(packet, lookup) {
  const { requestId, phase, focus } = packet;
  const source = files.find(file => file.path === focus);
  const lines = focus === 'lib/b.js' ? 2 : 1;
  assert.deepEqual(packet.files[0], { index: 0, path: focus, lines, spans: [[1, lines, source.text]] });
  const conclusion = 'The exported `one` => callers receive 1.';
  if (phase !== 'assess') {
    assert.equal(packet.read, undefined);
    assert.equal(packet.check, undefined);
    assert.equal(packet.available, undefined);
    assert.equal(packet.files.length, 1);
    let text = conclusion + ' [' + focus + ':1-' + lines + ']';
    await assert.rejects(async () => lookup.validate({ requestId: 'another', text }), /reservation/);
    if (focus === 'a.js') {
      assert.deepEqual(packet.catalog, { count: 3, directories: [['', 1], ['lib/', 2]] });
      assert.deepEqual(await lookup([{ paths: 'lib/' }]), ['lib/b.js', 'lib/c.js']);
      await assert.rejects(async () => lookup.validate({ requestId, text: text + ' [lib/b.js:2]' }), /outside/);
      if (phase === 'read') {
        const path = 'lib/b.js';
        assert.deepEqual(await lookup([{ paths: 'lib/' }, { path, start: 2, end: 2 }]), {
          paths: ['lib/b.js', 'lib/c.js'],
          files: [{ path, start: 2, end: 2, text: 'export const one = 1;\r\n' }],
        });
        await assert.rejects(async () => lookup.validate({ requestId, text: text + ' [lib/c.js:1]' }), /outside/);
        text += ' [lib/b.js:2]';
      }
    }
    const draft = { requestId, text };
    assert.equal(await lookup.validate(draft), true);
    return draft;
  }
  if (focus === 'a.js') {
    assert.equal(packet.catalog, undefined);
    assert.deepEqual(await lookup([{ paths: '' }]), ['a.js', 'lib/b.js']);
    assert.equal(packet.files.length, 2);
    assert.deepEqual(packet.files[1], {
      index: 1, path: 'lib/b.js', lines: 2, spans: [[2, 2, 'export const one = 1;\r\n']],
    });
    const path = packet.files[1].path;
    await assert.rejects(async () => lookup([path, 'lib/c.js']));
    await assert.rejects(async () => lookup([{ find: 'one', path: 'lib/c.js' }]));
    await assert.rejects(async () => lookup([{ paths: '' }, path, 'lib/c.js']));
    assert.deepEqual(await lookup([{ find: 'one' }, { paths: 'lib/' }, path]), {
      paths: [path], files: [files[1], { ...files[0], start: 1, end: 1 }],
    });
    assert.deepEqual((await lookup([{ find: 'one' }])).map(row => row.path), [focus, path]);
    assert.deepEqual(await lookup([path]), [files[1]]);
  }
  const draft = { requestId, leads: [], facts: [{ read: 0, check: 0, conclusion, lines: packet.lines,
    slots: [[0, packet.checklist.count - 1]] }] };
  assert.equal(await lookup.validate(draft), true);
  const reviewer = createReviewer(packet, lookup);
  const partial = { ...draft, facts: [{ read: 0, check: 0, conclusion, lines: packet.lines }] };
  const slots = draft.facts[0].slots;
  assert.deepEqual(await reviewer.inspect(partial), { ok: true, requestId,
    remaining: { lines: [], slots, candidates: [{ facts: [0], slots }] } });
  assert.equal(await reviewer.validate(partial), true);
  return draft;
}

function subprocess(root) {
  const path = join(root, 'review.mjs');
  const lookup = new URL('../src/coordinator/lookup.mjs', import.meta.url);
  const reviewer = new URL('../src/coordinator/reviewer.mjs', import.meta.url);
  writeFileSync(path, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { readSource, validateReply } from ${JSON.stringify(lookup.href)};
    import { createReviewer } from ${JSON.stringify(reviewer.href)};
    const files = ${JSON.stringify(files)};
    ${review}
    const packet = JSON.parse(readFileSync(0, 'utf8'));
    const result = await review(packet, Object.assign(readSource, { validate: validateReply }))
      .catch(error => ({ error: error.message }));
    console.log(JSON.stringify(result));
  `);
  return nodeWorker(path);
}

for (const channel of ['callback', 'node']) {
  test(channel + ' gets compact evidence directly and can expand only indexed assessor files', async t => {
    const root = mkdtempSync(join(tmpdir(), 'review delivery '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'journal');
    const session = await openSession(dir, { task: 'Check exported constants.', files });
    const result = await session.run(channel === 'node' ? subprocess(root) : review, 2);
    assert.deepEqual(result.calls.filter(call => call.error).map(call => call.error), []);
    assert.equal(result.complete, true);
    assert.equal(result.calls.length, files.length * 3);
    const pair = result.calls.filter(call => call.focus === 'a.js');
    assert.deepEqual(pair.find(call => call.phase === 'read').dispatch.selected, [
      { path: 'lib/b.js', start: 2, end: 2 },
    ]);
    assert.deepEqual(pair.find(call => call.phase === 'check').paths, ['a.js']);
    assert.deepEqual(pair.find(call => call.phase === 'assess').paths, ['a.js', 'lib/b.js']);
    assert.deepEqual((await openSession(dir)).report(), result);
  });
}
