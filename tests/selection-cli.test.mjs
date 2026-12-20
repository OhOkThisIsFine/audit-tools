import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const path = 'lib/math.ts';
const body = 'export function twice(n: number) {\r\n  return n * 2;\r\n}\r\n';
const files = [
  { path: 'entry.ts', text: 'export const result = twice(2);\n' },
  { path, text: '// start\r\n' + body + '// end' },
  { path: '--notes.js', text: '// twice is a function' },
];

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'private source selectors '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const save = (name, value) => writeFileSync(join(cwd, name), JSON.stringify(value));
  function run(args, status = 0) {
    const result = spawnSync(process.execPath, [cli, 'coordinate', ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, status, args.join(' ') + '\n' + result.stderr);
    if (!status) return JSON.parse(result.stdout);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
    return result.stderr;
  }
  save('input.json', { task: 'Check arithmetic.', files });
  const state = ['--state', 'journal'];
  const { requests: [left, right] } = run(['start', 'input.json', ...state, '--jobs', '2']);
  const source = ['source', ...state, '--request', left.requestId];
  return { cwd, save, run, state, source, left, right };
}

test('source selectors find private definitions, calls and ranges in original coordinates', t => {
  const { run, source, save } = fixture(t);
  const lookup = (...args) => run([...source, ...args]);
  const definition = [{ path, start: 2, end: 4, text: body }];
  assert.deepEqual(lookup('--symbol', 'twice'), definition);
  assert.deepEqual(lookup('--callers', 'twice'), [{ ...files[0], start: 1, end: 1 }]);
  assert.deepEqual(lookup('--enclosing', '3', '--', path), definition);
  assert.deepEqual(lookup('--lines', '2-4', path), definition);
  assert.deepEqual(lookup('--lines', '3', '--context', '1', path), definition);
  assert.deepEqual(lookup('--find', 'twice', '--context', '0', '--', 'entry.ts', '--notes.js'), [
    { ...files[2], start: 1, end: 1 }, { ...files[0], start: 1, end: 1 },
  ]);
  assert.deepEqual(lookup('--symbol', 'twice', '--', 'entry.ts'), []);
  assert.deepEqual(lookup('--', path), [files[1]]);
  save('queries.json', [{ path, start: 1, end: 2 }, { symbol: 'twice', path }]);
  assert.deepEqual(lookup('--query', 'queries.json'), [{ path, start: 1, end: 4, text: '// start\r\n' + body }]);
});

test('one query file can discover paths and retrieve whole files and matching spans', t => {
  const { run, save, source } = fixture(t);
  const lookup = queries => {
    save('queries.json', queries);
    return run([...source, '--query', 'queries.json']);
  };
  assert.deepEqual(lookup([{ symbol: 'twice' }, 'entry.ts', { paths: 'lib/' }, { callers: 'twice' }, 'entry.ts']), {
    paths: [path], files: [files[0], { path, start: 2, end: 4, text: body }],
  });
  assert.deepEqual(lookup([{ paths: 'absent' }, path]), { paths: [], files: [files[1]] });
  assert.deepEqual(lookup([{ paths: 'lib/' }, { find: 'absent' }]), { paths: [path], files: [] });
});

test('only lines actually delivered by the CLI support a reader citation and survive replay', t => {
  const { run, save, source, state, left, right } = fixture(t);
  assert.deepEqual(run([...source, '--lines', '3', path]), [{ path, start: 3, end: 3, text: '  return n * 2;\r\n' }]);
  const submit = ['submit', 'reply.json', ...state, '--jobs', '2'];
  save('reply.json', { requestId: left.requestId, text: 'Calling `twice` => doubles the input. [lib/math.ts:2]' });
  assert.match(run(submit, 2), /outside delivered source/);
  const text = 'Evaluating `n * 2` for 2 => 4. [lib/math.ts:3]';
  save('reply.json', { requestId: right.requestId, text });
  assert.match(run(submit, 2), /outside delivered source/);
  save('reply.json', { requestId: left.requestId, text });
  run(submit);
  const status = run(['status', ...state]);
  assert.equal(status.calls.length, 1);
  assert.deepEqual(status.calls[0].dispatch.ranges.filter(r => r.path === path), [{ path, start: 3, end: 3 }]);
});

test('invalid selectors fail without recording a lookup or starting a review', t => {
  const { run, save, source, left, cwd } = fixture(t);
  save('valid.json', [{ path, start: 1, end: 1 }]);
  for (const options of [
    ['--context', '1', path], ['--lines', '2'], ['--lines', '2-1', path], ['--lines', '1e0', path],
    ['--enclosing', '2-3', path], ['--enclosing', '0', path], ['--symbol', 'twice', '--context=-1'],
    ['--symbol', 'twice', '--find', 'n'], ['--symbol', 'twice', '--symbol', 'twice'],
    ['--query', 'valid.json', path], ['--query', 'valid.json', '--context', '0'],
    ['--query', 'valid.json', '--lines', '1', path],
  ]) run([...source, ...options], 2);
  for (const invalid of [
    [], [path], [null], { path }, [{ path, start: 1, end: 1 }, path],
    [{ paths: 'lib/' }, path, { path, start: 6, end: 6 }],
    [{ symbol: 'twice' }, { paths: '' }, 'unknown.ts'],
    [path, { paths: null }],
  ]) {
    save('invalid.json', invalid);
    run([...source, '--query', 'invalid.json'], 2);
  }
  run(['start', 'input.json', '--state', 'other', '--find', 'x'], 2);
  assert.equal(existsSync(join(cwd, 'other')), false);
  assert.equal(existsSync(join(cwd, 'journal', 'source-' + left.requestId)), false);
});
