import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLookup, readFrozen, sourceFor } from '../src/coordinator/lookup.mjs';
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

test('path search returns a literal union without source receipts and rejects mixed batches', () => {
  const lookup = createLookup([...files].reverse());
  assert.deepEqual(lookup(all), catalog);
  assert.deepEqual(lookup([{ paths: 'alpha' }, { paths: 'lib/' }, { paths: 'alpha' }]), catalog.slice(1, 3));
  assert.deepEqual(lookup([{ paths: 'Lib' }, { paths: '.*' }, { paths: '*.js' }, { paths: 'amount' }]), []);
  for (const invalid of [
    [{ paths: null }], [{ paths: 5 }], [{ paths: ['a.js'] }], [{ paths: '', context: 1 }],
    [{ paths: '', extra: true }], [{ find: 'amount' }, ...all], [...all, { symbol: 'amount' }], [...all, 'a.js'],
  ]) assert.throws(() => lookup(invalid));
  assert.deepEqual(lookup.paths, []);
  assert.deepEqual(lookup.ranges, []);
});

test('manual path discovery cannot authorize citations, expand assessor scope or change coverage', async t => {
  const dir = join(temporary(t), 'state');
  const session = await openSession(dir, { task: 'Check totals.', files });
  const { requests: [left, right] } = session.claim(2);
  const before = session.report();
  const journal = readdirSync(dir);
  assert.deepEqual(session.source(left.requestId, all), catalog);
  assert.deepEqual(sourceFor(dir, right.requestId, all), catalog);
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
});

test('source --paths supports literal terms and query files and refuses incompatible flags', async t => {
  const cwd = temporary(t);
  const dir = join(cwd, 'journal');
  const session = await openSession(dir, { task: 'Check totals.', files });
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
  assert.deepEqual(source(['--paths']), catalog);
  assert.deepEqual(source(['--paths', 'lib/', 'other']), catalog.slice(1, 4));
  assert.deepEqual(source(['--paths', '--', '--notes', 'lib/Z']), ['lib/Z.js', 'x/--notes.js']);
  writeFileSync(join(cwd, 'batch.json'), JSON.stringify([{ paths: 'other' }, { paths: 'lib/' }]));
  assert.deepEqual(source(['--query', 'batch.json']), catalog.slice(1, 4));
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
