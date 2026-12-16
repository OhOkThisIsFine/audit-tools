import assert from 'node:assert/strict';
import test from 'node:test';
import { inventory } from '../src/coordinator/inventory.mjs';

test('physical lines keep blank lines and mixed endings without a trailing phantom', () => {
  const { units, gaps } = inventory([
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

test('unit identities are deterministic even for aliases of the same text', () => {
  const files = ['z.ts', 'a#2.ts', 'ü.ts'].map(path => ({ path, text: 'const x = 2;' }));
  const result = inventory(files);
  assert.equal(files[0].path, 'z.ts');
  assert.deepEqual(result, inventory([...files].reverse()));
  assert.equal(new Set(result.units.map(u => u.id)).size, result.units.length);
  assert.throws(() => inventory([files[0], files[0]]), /Duplicate/);
  assert.throws(() => inventory([{ path: 'a.js' }]), /text/);
});

test('cover executable bodies including callbacks, but skip signatures without bodies', () => {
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
  const { units, gaps } = inventory([{ path: 'box.mts', text }]);
  assert.deepEqual(gaps, []);
  const bodies = units.filter(u => u.kind === 'function');
  assert.deepEqual(bodies.map(u => [u.start, u.end]), [[3, 3], [4, 4], [5, 5], [6, 9], [7, 7], [7, 7]]);
  assert.match(bodies[3].label, /update/);
  assert.match(bodies[4].label, /inner/);
  assert.match(bodies[5].label, /ArrowFunction/);
});

test('locate separate decisions, operands and calls sharing a line', () => {
  const { units, gaps } = inventory([{ path: 'view.tsx', text: 'const choose = a => a && f() ? g() : h()' }]);
  assert.deepEqual(gaps, []);
  const labels = units.filter(u => u.kind === 'expression').map(u => u.label);
  assert.ok(labels.includes('ConditionalExpression 1:21-1:40'));
  assert.ok(labels.includes('BinaryExpression && 1:21-1:28'));
  assert.ok(labels.includes('Identifier 1:21-1:21'));
  assert.deepEqual(labels.filter(label => label.startsWith('CallExpression')), [
    'CallExpression 1:26-1:28', 'CallExpression 1:32-1:34', 'CallExpression 1:38-1:40',
  ]);
});

test('preserve physical coverage and explicit gaps even if syntax is missing or malformed', () => {
  const { units, gaps } = inventory([
    { path: 'a.py', text: 'def f():\n    pass' },
    { path: 'b.ts', text: 'function run( {' },
    { path: 'c.cjs', text: 'module.exports = function() {}' },
  ]);
  assert.equal(units.filter(u => u.kind === 'line').length, 4);
  assert.equal(units.filter(u => u.kind === 'module').length, 3);
  assert.match(gaps[0], /No JS\/TS syntax inventory for a\.py/);
  assert.match(gaps[1], /^b\.ts:1:\d+ TS\d+/);
  assert.ok(units.some(u => u.path === 'c.cjs' && u.kind === 'function'));
});
