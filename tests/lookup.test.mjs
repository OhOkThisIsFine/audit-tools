import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { consulted, createLookup, readFrozen } from '../src/coordinator/lookup.mjs';
import { nodeWorker } from '../src/coordinator/worker.mjs';

const files = [
  { path: 'a/source', text: 'α\r\nbeta\n' },
  { path: 'b.ext', text: 'plain text' },
  { path: 'empty', text: '' },
];

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review lookup '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('lookups are isolated, exact, atomic and free of filesystem reads', () => {
  const left = createLookup(files), right = createLookup(files);
  for (const paths of [[], null, 'a/source', ['a/source', '../b.ext'], ['B.ext'], ['a\\source'], Array(1)]) {
    assert.throws(() => left(paths), /exact paths/);
  }
  assert.deepEqual(left.paths, []);
  assert.deepEqual(left(['empty', 'a/source']), [files[2], files[0]]);
  assert.deepEqual(left(['empty', 'a/source', 'empty', 'a/source']), [files[2], files[0]]);
  left(['a/source'])[0].text = 'changed';
  assert.deepEqual(left(['a/source']), [files[0]]);
  assert.deepEqual(left.paths, ['empty', 'a/source']);
  assert.deepEqual(right.paths, []);
});

test('manual lookup checks snapshot identity and records only requested names per reservation', t => {
  const dir = temporary(t);
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const frozen = { item: { files } };
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  const save = snapshot => writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snapshot));
  save({ frozen, hash });
  assert.throws(() => readFrozen(dir, '../a', ['empty']), /requestId/);
  assert.throws(() => readFrozen(dir, a, ['empty'], b), /snapshot/);
  assert.throws(() => readFrozen(dir, a, ['snapshot.json'], hash), /exact paths/);
  assert.throws(() => readFrozen(dir, a, [{ find: 'a' }], hash), /new review journal/);
  assert.deepEqual(consulted(dir, a), []);
  assert.deepEqual(readFrozen(dir, a, ['empty', 'b.ext'], hash), [files[2], files[1]]);
  assert.deepEqual(readFrozen(dir, a, ['b.ext', 'a/source'], hash), [files[1], files[0]]);
  const root = join(dir, 'source-' + a);
  for (const file of readdirSync(root)) {
    const paths = JSON.parse(readFileSync(join(root, file), 'utf8'));
    assert.ok(paths.every(path => files.some(f => f.path === path)));
  }
  writeFileSync(join(root, 'interrupted.tmp'), '{');
  assert.deepEqual(consulted(dir, a), ['a/source', 'b.ext', 'empty']);
  assert.deepEqual(consulted(dir, b), []);
  save({ frozen: { item: { files: [] } }, hash });
  assert.throws(() => readFrozen(dir, b, ['empty'], hash), /snapshot/);
});

test('concurrent Node workers look up private source without restarting or exposing other requests', async t => {
  const dir = temporary(t);
  const script = join(dir, 'reader.mjs');
  const module = new URL('../src/coordinator/lookup.mjs', import.meta.url);
  writeFileSync(script, `
    import { readFileSync, readdirSync } from 'node:fs';
    import { readSource } from ${JSON.stringify(module.href)};
    import assert from 'node:assert/strict';
    const { path } = JSON.parse(readFileSync(0, 'utf8'));
    assert.deepEqual(readdirSync('.'), []);
    if (path) {
      await assert.rejects(readSource(['outside']), /exact paths/);
      const [own, empty] = await Promise.all([readSource([path]), readSource(['empty'])]);
      console.log(JSON.stringify({ own, empty, cwd: process.cwd() }));
    } else {
      await assert.rejects(readSource(['empty']), /coordinator reader/);
      console.log(JSON.stringify({ isolated: true }));
    }
  `);
  const worker = nodeWorker(script);
  let started = 0;
  const ids = ['c'.repeat(64), 'd'.repeat(64)];
  const lookups = ids.map(id => createLookup(files, dir, id));
  const replies = await Promise.all(lookups.map((lookup, i) =>
    worker({ path: files[i].path }, () => { started++; }, paths => {
      assert.equal(started, 2);
      return lookup(paths);
    })));
  for (const [i, reply] of replies.entries()) {
    assert.equal(reply.error, undefined);
    assert.deepEqual(reply.own, [files[i]]);
    assert.deepEqual(reply.empty, [files[2]]);
    assert.deepEqual(lookups[i].paths, [files[i].path, 'empty']);
    assert.deepEqual(consulted(dir, ids[i]), lookups[i].paths);
    assert.equal(existsSync(reply.cwd), false);
  }
  assert.notEqual(replies[0].cwd, replies[1].cwd);
  assert.deepEqual(await worker({}), { isolated: true });
});
