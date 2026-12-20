import assert from 'node:assert/strict';
import test from 'node:test';
import { targets } from '../src/coordinator/assignments.mjs';
import { compactChecklist, expandChecklist } from '../src/coordinator/checklist.mjs';
import { inventory } from '../src/coordinator/inventory.mjs';
import { openSession } from '../src/coordinator/session.mjs';
import { reviewerView } from '../src/coordinator/view.mjs';

function verify(units) {
  const rows = units.filter(u => u.kind !== 'line').map(({ kind, label }, index) => [index, kind, label]);
  const checklist = JSON.parse(JSON.stringify(compactChecklist(units)));
  assert.deepEqual(expandChecklist(checklist), rows);
  return checklist;
}

test('grouping preserves every explicit slot and label, including repeats and user-supplied descriptions', () => {
  assert.deepEqual(verify([]), { count: 0, groups: [] });
  const units = [
    { kind: 'line', start: 1 }, { kind: 'line', start: 2 }, { kind: 'module', label: 'Module' },
    { kind: 'expression', label: 'Identifier 1:1-1:5' }, { kind: 'expression', label: 'Identifier 1:1-1:5' },
    { kind: 'function', label: 'outer 1:1-2:8' }, { kind: 'expression', label: 'A @🧭 new\nline 1:1-1:10' },
    { kind: 'expression', label: '1 \t odd label 10-20' }, { kind: 'structure', label: 'Inventory 1-2' },
    { kind: 'interaction', label: 'Line 1 uses strange file 1:1-1:3' },
  ];
  const original = structuredClone(units);
  const checklist = verify(units);
  assert.deepEqual(units, original);
  assert.deepEqual(targets(units), { lines: [[1, 2]], checklist });
  assert.deepEqual(checklist.groups, [
    ['module', ['0 Module']], ['expression@1', ['1 Identifier 1-5', '2 Identifier 1-5']],
    ['function', ['3 outer 1:1-2:8']], ['expression@1', ['4 A @🧭 new\nline 1-10']],
    ['expression', ['5 1 \t odd label 10-20']], ['structure', ['6 Inventory 1-2']],
    ['interaction', ['7 Line 1 uses strange file 1:1-1:3']],
  ]);
});

test('the decoder rejects gaps, duplicates, shifted slots and missing coordinate fields', () => {
  for (const groups of [
    [], [['expression', []]], [['unknown', ['0 X']]], [['module@1', ['0 X 1-2']]],
    [['expression', ['1 A', '2 B']]], [['expression', ['0 A', '0 B']]],
    [['expression@4', ['0 A 1-3', '1 B']]], [['function', ['0 A', '1 ']]],
  ]) assert.throws(() => expandChecklist({ count: 2, groups }), /checklist/);
});

test('live checklist matches the inventory, including line and column coordinates across grammars', async () => {
  for (const file of [
    { path: 'a.ts', text: 'export function add(a: number) {\r\n  return a + 1;\r\n}' },
    { path: 'a.py', text: 'def double(x):\n  return x * 2' },
  ]) {
    const files = [file];
    const { units } = await inventory(files);
    const session = await openSession(null, { task: 'Check output.', files });
    const readers = session.claim(2).requests;
    for (const packet of readers) {
      assert.deepEqual(reviewerView(packet), packet);
      session.submit({ requestId: packet.requestId, text: 'Input 1 => `return` yields 2. [' + file.path + ':2]' });
    }
    const packet = session.next();
    assert.ok('checklist' in packet);
    assert.match(packet.guide, /kind@line/);
    assert.deepEqual(packet.checklist, verify(units));
    assert.deepEqual(reviewerView(JSON.parse(JSON.stringify(packet))), packet);
    assert.equal('units' in packet, false);
    assert.equal('catalog' in packet, false);
  }
});
