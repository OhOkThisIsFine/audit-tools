import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLookup, readFrozen, sourceFor } from '../src/coordinator/lookup.mjs';
import { compactPaths, expandPaths } from '../src/coordinator/paths.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const catalog = ['a.js', 'lib/Z.js', 'lib/alpha.js', 'other.js', 'x/--notes.js'];
const files = catalog.map(path => ({ path, text: 'export const amount = 5;' }));
const all = [{ paths: '' }];

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'path search '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('path results group consecutive siblings only when the compact JSON shrinks', () => {
  const bytes = rows => Buffer.byteLength(JSON.stringify(rows));
  for (const prefix of ['', 'x/', '123456/', '1234567/', '猫🐾/', 'a\t"b\n/']) {
    for (const names of [['a'], ['a', 'b'], ['a', 'b', 'c', 'd', 'e']]) {
      const flat = names.map(name => prefix + name);
      const grouped = [[prefix, names]];
      assert.deepEqual(compactPaths(flat), bytes(grouped) < bytes(flat) ? grouped : flat);
    }
  }
  const rows = [
    'root.js', ['folder/猫/', [' a,b ', 'a"\n.js', 'a"\n.js']],
    'folder/猫/nested/a.js', ['folder/猫/', ['z.js', '😺.js']], 'other.js',
  ];
  const paths = [
    'root.js', 'folder/猫/ a,b ', 'folder/猫/a"\n.js', 'folder/猫/a"\n.js',
    'folder/猫/nested/a.js', 'folder/猫/z.js', 'folder/猫/😺.js', 'other.js',
  ];
  assert.deepEqual(compactPaths(paths), rows);
  assert.deepEqual(expandPaths(JSON.parse(JSON.stringify(rows))), paths);
  assert.ok(bytes(rows) < bytes(paths));
  assert.deepEqual(expandPaths(compactPaths([])), []);
});

test('decoding rejects malformed path rows', () => {
  assert.throws(() => expandPaths(null));
  for (const row of [
    '', 'folder/', 1, {}, [], ['folder/'], ['folder/', [], 'extra'], ['folder/', []],
    ['folder', ['a']], ['folder/', 'a'], ['folder/', [1]], ['folder/', ['']], ['folder/', ['a/b']],
  ]) assert.throws(() => expandPaths([row]));
});

test('path search returns a literal union and rejects malformed batches without receipts', () => {
  const lookup = createLookup([...files].reverse());
  assert.deepEqual(lookup(all), catalog);
  assert.deepEqual(lookup([{ paths: 'alpha' }, { paths: 'lib/' }, { paths: 'alpha' }]), catalog.slice(1, 3));
  assert.deepEqual(lookup([{ paths: 'Lib' }, { paths: '.*' }, { paths: '*.js' }, { paths: 'amount' }]), []);
  for (const invalid of [
    [{ paths: null }], [{ paths: 5 }], [{ paths: ['a.js'] }], [{ paths: '', context: 1 }],
    [{ paths: '', extra: true }], [{ paths: '', find: 'amount' }], ['a.js', { find: 'amount' }],
    ['a.js', ...all, { path: 'a.js', start: 1, end: 2 }], [{ find: 'amount' }, ...all, 'unknown.js'],
    ['a.js', { find: 'amount' }, { paths: 5 }],
  ]) assert.throws(() => lookup(invalid));
  assert.deepEqual(lookup.paths, []);
  assert.deepEqual(lookup.ranges, []);
});

test('a combined lookup separates name matches from evidence and suppresses covered spans', () => {
  const lookup = createLookup([...files].reverse());
  const span = { path: 'a.js', start: 1, end: 1 };
  assert.deepEqual(lookup([{ paths: 'missing' }, 'other.js']), { paths: [], files: [files[3]] });
  assert.deepEqual(lookup([
    span, { paths: 'alpha' }, 'other.js', { find: 'amount', path: 'other.js' },
    { paths: 'lib/' }, 'other.js', { find: 'amount', path: 'a.js' },
  ]), { paths: catalog.slice(1, 3), files: [files[3], { ...files[0], ...span }] });
  assert.deepEqual(lookup.paths, ['other.js']);
  assert.deepEqual(lookup.ranges, [span]);
});

test('manual path discovery cannot authorize citations, expand assessor scope or change coverage', async t => {
  const dir = join(temporary(t), 'state');
  const session = await openSession(dir, { task: 'Check totals.', files });
  const { requests: [left, right] } = session.claim(2);
  const before = session.report();
  const journal = readdirSync(dir);
  assert.deepEqual(session.source(left.requestId, all), catalog);
  assert.deepEqual(sourceFor(dir, right.requestId, all), catalog);
  assert.deepEqual(sourceFor(dir, left.requestId, [{ find: 'absent' }, ...all]), { paths: catalog, files: [] });
  assert.throws(() => sourceFor(dir, left.requestId, ['other.js', ...all, { path: 'other.js', start: 2, end: 2 }]));
  assert.deepEqual(readdirSync(dir), journal);
  assert.deepEqual(session.report(), before);
  assert.throws(() => session.validate({
    requestId: left.requestId, text: 'Reading `amount` => 5. [other.js:1]',
  }), /outside delivered source/);

  session.source(left.requestId, ['lib/alpha.js', 'lib/Z.js']);
  for (const { requestId } of [left, right]) {
    session.submit({ requestId, text: 'Reading `amount` => 5. [a.js:1]' });
  }
  assert.deepEqual(session.report().calls[1].paths, ['a.js']);
  assert.throws(() => sourceFor(dir, left.requestId, all), /No outstanding reservation/);
  const [assessor] = session.claim(1).requests;
  assert.equal(assessor.phase, 'assess');
  assert.deepEqual(session.source(assessor.requestId, all), catalog.slice(0, 3));
  assert.deepEqual(sourceFor(dir, assessor.requestId, all), catalog.slice(0, 3));
  assert.deepEqual(session.source(assessor.requestId, [{ paths: 'other' }]), []);
  assert.deepEqual(sourceFor(dir, assessor.requestId, [...all, 'lib/Z.js']), {
    paths: catalog.slice(0, 3), files: [files[1]],
  });
  assert.throws(() => session.source(assessor.requestId, [...all, 'other.js']));
  assert.throws(() => sourceFor(dir, assessor.requestId, [...all, { path: 'other.js', find: 'amount' }]));
});

test('a combined receipt survives restart without authorizing names, other lines or other reviewers', async t => {
  const dir = join(temporary(t), 'state');
  const part = { path: 'lib/alpha.js', start: 2, end: 2 };
  const session = await openSession(dir, { task: 'Check totals.', files: files.map(file =>
    file.path === part.path ? { ...file, text: '// private\r\n' + file.text } : file) });
  const { requests: [left, right] } = session.claim(2);
  const query = [...all, part, 'lib/Z.js'];
  assert.deepEqual(sourceFor(dir, left.requestId, query), {
    paths: catalog, files: [files[1], { ...files[2], ...part }],
  });
  const resumed = await openSession(dir);
  const text = 'Reading `amount` => 5. [a.js:1] [lib/Z.js:1] [lib/alpha.js:2]';
  for (const extra of ['[lib/alpha.js:1]', '[other.js:1]']) {
    assert.throws(() => resumed.validate({ requestId: left.requestId, text: text + ' ' + extra }), /outside/);
  }
  assert.throws(() => resumed.validate({ requestId: right.requestId, text }), /outside/);
  resumed.submit({ requestId: left.requestId, text });
  const { dispatch } = resumed.report().calls[0];
  assert.deepEqual(dispatch.consulted, ['lib/Z.js']);
  assert.deepEqual(dispatch.selected, [part]);
  assert.throws(() => sourceFor(dir, left.requestId, query), /outstanding reservation/);
  assert.deepEqual((await openSession(dir)).report(), resumed.report());
});

test('source --paths supports literal terms and query files and refuses incompatible flags', async t => {
  const cwd = temporary(t);
  const dir = join(cwd, 'journal');
  const siblings = ['z/packages/a.js', 'z/packages/b.js'];
  const session = await openSession(dir, {
    task: 'Check totals.', files: [...files, ...siblings.map(path => ({ path, text: '' }))],
  });
  const [{ requestId }] = session.claim(1).requests;
  const journal = readdirSync(dir);
  function source(args, status = 0) {
    const result = spawnSync(process.execPath,
      [cli, 'coordinate', 'source', '--state', dir, '--request', requestId, ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    if (!status) return JSON.parse(result.stdout);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
  }
  const group = ['z/packages/', ['a.js', 'b.js']];
  assert.deepEqual(source(['--paths']), [...catalog, group]);
  assert.deepEqual(source(['--paths', 'absent']), []);
  assert.deepEqual(session.source(requestId, all), [...catalog, ...siblings]);
  assert.deepEqual(sourceFor(dir, requestId, all), [...catalog, ...siblings]);
  assert.deepEqual(source(['--paths', 'lib/', 'other']), catalog.slice(1, 4));
  assert.deepEqual(source(['--paths', '--', '--notes', 'lib/Z']), ['lib/Z.js', 'x/--notes.js']);
  writeFileSync(join(cwd, 'batch.json'), JSON.stringify([{ paths: 'other' }, { paths: 'lib/' }, { paths: 'packages' }]));
  assert.deepEqual(source(['--query', 'batch.json']), [...catalog.slice(1, 4), group]);
  for (const flags of [['--paths'], ['--context', '0'], ['--find', 'amount'], ['--query', 'batch.json']]) {
    source(['--paths', ...flags], 2);
  }
  assert.deepEqual(readdirSync(dir), journal);
});

test('path search keeps the legacy journal refusal', t => {
  const dir = temporary(t);
  const frozen = { item: { files } };
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ frozen, hash }));
  assert.throws(() => readFrozen(dir, 'a'.repeat(64), all, hash), /new review journal/);
});

test('version 10 still lists paths but refuses combined receipts before writing', t => {
  const dir = temporary(t);
  const frozen = { version: 10, dependencyDigest: '0'.repeat(64), item: { files } };
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ frozen, hash }));
  const id = 'a'.repeat(64);
  assert.deepEqual(readFrozen(dir, id, all, hash), catalog);
  const query = [...all, 'a.js', { path: 'other.js', start: 1, end: 1 }];
  assert.throws(() => readFrozen(dir, id, query, hash), /new review journal/);
  assert.deepEqual(readdirSync(dir), ['snapshot.json']);
});

test('catalog counts cover skipped paths and direct children while discovery delivers no skipped evidence', async () => {
  const names = ['a.js', 'a/x.js', 'a/nested/x.js', 'ab/x.js', 'a/y.js', 'z.js', 'legacy/old.js'];
  const s = await openSession(null, {
    task: 'Check exports.', files: names.map(path => ({ path, text: 'export const amount = 5;' })),
    settings: { activeOnly: true, retiredPaths: ['legacy'] },
  });
  const [first, second] = s.claim(2).requests;
  const baseline = structuredClone(second);
  assert.deepEqual(first.catalog, {
    count: names.length, directories: [['', 2], ['a/nested/', 1], ['a/', 2], ['ab/', 1], ['legacy/', 1]],
  });
  assert.deepEqual(s.source(first.requestId, all), [...names].sort());
  assert.deepEqual(s.source(first.requestId, [{ paths: 'a/' }]), ['a/nested/x.js', 'a/x.js', 'a/y.js']);
  first.catalog.directories.pop();
  s.submit({ requestId: first.requestId, text: 'Reading `amount` => 5. [a.js:1]' });
  assert.deepEqual(s.next(second.requestId), baseline);
  assert.deepEqual(s.report().skippedEvidence, []);
  assert.deepEqual(s.report().calls[0].paths, ['a.js']);
});
