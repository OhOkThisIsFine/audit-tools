import assert from 'node:assert/strict';
import test from 'node:test';
import { planReview, compareInventory } from '../src/plan.mjs';

const snapshot = {
  commit: 'frozen', tracked: 3, excluded: 1, gaps: [],
  files: new Map([
    ['cli.ts', "import { run } from './worker.js';\r\nconst commands = [\r\n  ['show', run],\r\n  ['preview', run],\r\n];"],
    ['worker.ts', "export function run() { return 'résumé'; }\n// unrelated detail"],
  ]),
};

test('one operation per command, one copy of each cited line', () => {
  const plan = planReview(snapshot, { evidence: true });
  assert.deepEqual(plan.operations.map(op => op.name), ['show', 'preview']);
  assert.ok(plan.operations.every(op => op.question.includes(op.name)));
  assert.equal(plan.inventory.assigned, 2);
  assert.equal(plan.evidence.length, 2);
  assert.equal(plan.evidence[0].text, "  ['show', run],\n  ['preview', run],");
  assert.equal(plan.evidence[1].text, "export function run() { return 'résumé'; }");
  assert.equal(plan.inventory.evidenceBytes, Buffer.byteLength(plan.evidence[0].text + plan.evidence[1].text));
  assert.equal('evidence' in planReview(snapshot), false);
});

test('the reference cannot seed detection or turn broad file coverage into command coverage', () => {
  const plan = planReview(snapshot);
  const row = { entry: 'cli.ts', name: 'absent', handler: 'worker.ts' };
  const wrong = { ...row, name: 'show', handler: 'wrong.ts' };
  const result = compareInventory(plan, [row, wrong]);
  assert.equal(result.matched, 0);
  assert.deepEqual(result.missing, [row]);
  assert.deepEqual(result.mismatched, [{ ...wrong, actual: 'worker.ts' }]);
  assert.deepEqual(result.additional, [{ ...row, name: 'preview' }]);
  assert.deepEqual(plan, planReview(snapshot));
  assert.throws(() => compareInventory(plan, [row, row]), /Duplicate/);
  assert.throws(() => compareInventory(plan, [{}]), /entry/);
  assert.throws(() => compareInventory(plan, []), /nonempty/);
});

test('an inline implementation has one source span and one assigned question', () => {
  const text = "const commands = { show: () => 1 };";
  const files = new Map([['inline.js', text]]);
  const plan = planReview({ ...snapshot, files }, { evidence: true });
  assert.equal(plan.inventory.evidenceBytes, Buffer.byteLength(text));
  assert.equal(plan.evidence.length, 1);
  assert.equal(plan.operations.length, 1);
});

test('evidence follows the same Unicode line boundaries as the parser', () => {
  const files = new Map([['cli.js', '// header\u2028function run() {}\u2029const commands = { run };']]);
  const plan = planReview({ ...snapshot, files }, { evidence: true });
  assert.deepEqual(plan.evidence, [
    { path: 'cli.js', start: 2, end: 3, text: 'function run() {}\nconst commands = { run };' },
  ]);
});

test('missing registrations and implementations stay visible', () => {
  const none = planReview(snapshot, { entry: 'worker.ts' });
  assert.equal(none.inventory.assigned, 0);
  assert.match(none.gaps[0].reason, /No supported/);
  assert.throws(() => planReview(snapshot, { entry: 'untracked.js' }), /not a readable source/);
  const files = new Map([['cli.ts', snapshot.files.get('cli.ts')]]);
  const unresolved = planReview({ ...snapshot, files });
  assert.equal(unresolved.inventory.registrations, 2);
  assert.equal(unresolved.inventory.assigned, 0);
  assert.equal(unresolved.gaps.length, 2);
});
