import assert from 'node:assert/strict';
import test from 'node:test';
import { inventory } from '../src/coordinator/inventory.mjs';

test('physical lines keep blank lines and mixed endings without a trailing phantom', async () => {
  const { units, gaps } = await inventory([
    { path: 'a.js', text: '// a\r\n\r// b\n\u2028\u2029// c' },
    { path: 'b.ts', text: '\r\n\n' },
    { path: 'empty.js', text: '' },
  ]);
  assert.deepEqual(gaps, []);
  assert.deepEqual(units.filter(u => u.kind === 'module').map(u => [u.path, u.start, u.end]),
    [['a.js', 1, 6], ['b.ts', 1, 2], ['empty.js', 1, 0]]);
  const lines = units.filter(u => u.kind === 'line');
  assert.ok(lines.every(u => u.start === u.end));
  assert.deepEqual(lines.map(u => u.start), [1, 2, 3, 4, 5, 6, 1, 2]);
});

test('unit identities are deterministic even for aliases of the same text', async () => {
  const files = ['z.ts', 'a#2.ts', 'ü.ts'].map(path => ({ path, text: 'const x = 2;' }));
  const result = await inventory(files);
  assert.equal(files[0].path, 'z.ts');
  assert.deepEqual(result, await inventory([...files].reverse()));
  assert.equal(new Set(result.units.map(u => u.id)).size, result.units.length);
  await assert.rejects(inventory([files[0], files[0]]), /Duplicate/);
  await assert.rejects(inventory([{ path: 'a.js' }]), /text/);
});

test('cover executable bodies including callbacks, but skip signatures without bodies', async () => {
  const text = [
    'declare function log(x: string): void;',
    'class Box {',
    '  static { log("ready"); }',
    '  constructor() {}',
    '  get count() { return 1; }',
    '  update() {',
    '    function inner() { return [1].map(x => x + 1); }',
    '    return inner();',
    '  }',
    '}',
  ].join('\r\n');
  const { units, gaps } = await inventory([{ path: 'box.mts', text }]);
  assert.deepEqual(gaps, []);
  const bodies = units.filter(u => u.kind === 'function');
  assert.deepEqual(bodies.map(u => [u.start, u.end]), [[3, 3], [4, 4], [5, 5], [6, 9], [7, 7], [7, 7]]);
  assert.match(bodies[3].label, /update/);
  assert.match(bodies[4].label, /inner/);
  assert.match(bodies[5].label, /ArrowFunction/);
});

test('locate separate decisions, operands and calls sharing a line', async () => {
  const { units, gaps } = await inventory([{ path: 'view.tsx', text: 'const choose = a => a && f() ? g() : h()' }]);
  assert.deepEqual(gaps, []);
  const labels = units.filter(u => u.kind === 'expression').map(u => u.label);
  assert.ok(labels.includes('ConditionalExpression 1:21-1:40'));
  assert.ok(labels.includes('BinaryExpression && 1:21-1:28'));
  assert.ok(labels.includes('Identifier 1:21-1:21'));
  assert.deepEqual(labels.filter(label => label.startsWith('CallExpression')), [
    'CallExpression 1:26-1:28', 'CallExpression 1:32-1:34', 'CallExpression 1:38-1:40',
  ]);
});

test('the dependency index records named calls and enclosing bodies without changing replay coverage', async () => {
  const path = 'handlers.ts';
  const text = [
    'declare function missing(): void;',
    'class Box {',
    '  constructor() {}',
    '  run() {',
    '    return service?.send?.(',
    '      [1].map(x => normalize(x)));',
    '  }',
    '}',
    'const make = (() => new Box()) satisfies Factory;',
    'const api = { handler: () => (make!)() };',
    'api.work = function () { api["handler"](); };',
    'function normalize(x: number) { return x; }',
    'api[dynamic](); // skipped()',
    'const message = "fake()";',
  ].join('\r\n');
  const { dependencies, ...ledger } = await inventory([{ path, text }]);
  assert.deepEqual(dependencies.definitions, [
    ['Box', path, 3, 3], ['run', path, 4, 7], ['', path, 6, 6],
    ['make', path, 9, 9], ['handler', path, 10, 10], ['work', path, 11, 11], ['normalize', path, 12, 12],
  ]);
  assert.deepEqual(dependencies.calls, [
    ['send', path, 5, 6], ['map', path, 6, 6], ['normalize', path, 6, 6],
    ['Box', path, 9, 9], ['make', path, 10, 10], ['handler', path, 11, 11],
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(dependencies)), dependencies);
  assert.deepEqual(await inventory([{ path, text }], false),
    { ...ledger, dependencies: { definitions: [], calls: [] } });
});

test('Python candidate names and calls use physical lines and retain anonymous enclosing bodies', async () => {
  const path = 'example.py';
  const text = [
    '# not_a_call()', 'def run():', '    return client.send(', '        lambda x: convert(x))',
    'message = "fake()"', 'factory()()', 'handlers[name]()',
  ].join('\r\n');
  const { dependencies, ...ledger } = await inventory([{ path, text }]);
  assert.deepEqual(dependencies, {
    definitions: [['run', path, 2, 4], ['', path, 4, 4]],
    calls: [['send', path, 3, 4], ['convert', path, 4, 4], ['factory', path, 6, 6]],
  });
  assert.deepEqual(await inventory([{ path, text }], false),
    { ...ledger, dependencies: { definitions: [], calls: [] } });
});

test('mix grammars and keep both recovered syntax and mandatory review on parse errors', async () => {
  const { units, gaps, syntax } = await inventory([
    { path: 'a.py', text: 'def f():\n    pass' },
    { path: 'b.ts', text: 'function run( {' },
    { path: 'c.cjs', text: 'module.exports = function() {}' },
  ]);
  assert.equal(units.filter(u => u.kind === 'line').length, 4);
  assert.equal(units.filter(u => u.kind === 'module').length, 3);
  assert.deepEqual(gaps, []);
  assert.deepEqual(syntax.map(s => [s.grammar, s.manual]),
    [['python', false], ['typescript', true], ['typescript', false]]);
  assert.match(syntax[1].diagnostics[0], /^b\.ts:1:\d+ TS\d+/);
  assert.deepEqual(units.filter(u => u.kind === 'structure').map(u => u.path), ['b.ts']);
  assert.ok(units.some(u => u.path === 'a.py' && u.kind === 'function'));
  assert.ok(units.some(u => u.path === 'c.cjs' && u.kind === 'function'));
});

test('Python bodies and expressions join the same inventory as physical lines', async () => {
  const { units, gaps } = await inventory([{ path: 'a.py', text: 'def total(): return 1' }]);
  assert.deepEqual(gaps, []);
  assert.deepEqual(units.slice(0, 2).map(u => [u.id, u.kind]), [['u0', 'module'], ['u1', 'line']]);
  assert.ok(units.some(u => u.kind === 'function'));
  assert.ok(units.some(u => u.kind === 'expression'));
});
