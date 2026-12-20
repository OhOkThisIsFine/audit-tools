import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionAnchors } from '../src/coordinator/anchors.mjs';
import { boundaries } from '../src/coordinator/boundaries.mjs';
import { inventory } from '../src/coordinator/inventory.mjs';
import { dependencyIndex } from '../src/coordinator/selection.mjs';

test('both readers get the same original coordinates for named targets regardless of private source choices', async () => {
  const focus = {
    path: 'app.ts',
    text: "import {\r\n  parse as decode,\r\n  $emit\r\n} from './codec.js';\r\n" +
      "import './init.js';\r\n// secret()\r\n$emit(decode('literal'));\r\n",
  };
  const files = [focus, {
    path: 'codec.ts',
    text: 'export function parse(s) {\n  return s;\n}\nexport const $emit = x => x;\n' +
      'function parser() {}\nfunction literal() {}\nfunction secret() {}\nfunction codec() {}\n',
  }, { path: 'init.ts', text: 'function unused() {}' },
  { path: 'other.ts', text: 'export function parse() {}' }];
  const connections = boundaries(files).map(e => [e.line, e.to]);
  assert.deepEqual(connections, [[4, 'codec.ts'], [5, 'init.ts']]);
  const { dependencies } = await inventory(files);
  const index = dependencyIndex(() => dependencies);
  const common = { focus: focus.path, connections, files: [focus], excerpts: [] };
  const before = structuredClone({ dependencies, common });
  const expected = [[0, [['parse', 1, 3], ['$emit', 4, 4]]]];
  assert.deepEqual(connectionAnchors({ ...common, phase: 'read' }, index), expected);
  const check = { ...common, phase: 'check', files: [...files].reverse(),
    excerpts: [{ path: 'private.ts', text: 'secret(); unused()' }] };
  assert.deepEqual(connectionAnchors(check, index), expected);
  assert.deepEqual({ dependencies, common }, before);
});

test('excerpts preserve connection indexes, exact identifiers and distinct ambiguous definitions', () => {
  const index = dependencyIndex(() => ({ definitions: [
    ['λ', 'lib.py', 3, 5], ['λ', 'lib.py', 9, 12], ['inner', 'lib.py', 10, 11],
    ['hidden', 'lib.py', 14, 15], ['', 'lib.py', 16, 18], ['λ', 'other.py', 1, 2],
  ] }));
  const focus = 'a.py';
  const packet = {
    phase: 'read', focus, connections: [[2, 'data.bin'], [7, 'lib.py']], files: [],
    excerpts: [{ path: focus, text: 'from lib import λ as run\n' },
      { path: focus, text: 'x = inner(hidden_suffix)\n' }],
  };
  assert.deepEqual(connectionAnchors(packet, index), [[1, [['λ', 3, 5], ['λ', 9, 12], ['inner', 10, 11]]]]);
});

test('skip assessors and avoid loading the parser index without a connection and focus identifiers', () => {
  const index = dependencyIndex(() => assert.fail('unnecessary parser lookup'));
  const request = { focus: 'a.js', files: [{ path: 'a.js', text: 'work()' }], excerpts: [] };
  const connections = [[1, 'b.js']];
  assert.deepEqual(connectionAnchors({ ...request, phase: 'assess', connections }, index), []);
  assert.deepEqual(connectionAnchors({ ...request, phase: 'check' }, index), []);
  assert.deepEqual(connectionAnchors({ ...request, phase: 'check', connections, files: [] }, index), []);
  assert.deepEqual(connectionAnchors({ ...request, phase: 'read', connections,
    files: [{ path: 'a.js', text: '' }] }, index), []);
});
