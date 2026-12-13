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

test('aliases cite the re-export chain in order and share one copy of the implementation', () => {
  const files = new Map([
    ['cli.ts', `import { run, forwarded } from './api/index.js';
const commands = { run, force: forwarded, again: forwarded };`],
    ['api/index.ts', `export { go as forwarded } from './bridge.js';
const handler = value => String(value);
export { handler as run };`],
    ['api/bridge.ts', "export { run as go } from './index.js';"],
  ]);
  const input = { ...snapshot, files };
  const plan = planReview(input, { entry: 'cli.ts', evidence: true });
  assert.deepEqual(plan.gaps, []);
  assert.equal(plan.inventory.assigned, 3);
  const chain = [{ path: 'api/index.ts', start: 1, end: 1 }, { path: 'api/bridge.ts', start: 1, end: 1 }];
  assert.deepEqual(plan.operations.map(op => op.reExports), [undefined, chain, chain]);
  assert.deepEqual(plan.operations, planReview(input).operations);
  assert.equal(plan.evidence.filter(block => block.path === 'api/bridge.ts').length, 1);
  assert.deepEqual(plan.evidence.filter(block => block.path === 'api/index.ts'), [{
    path: 'api/index.ts', start: 1, end: 2, text: files.get('api/index.ts').split('\n').slice(0, 2).join('\n'),
  }]);
  const row = { entry: 'cli.ts', handler: 'api/index.ts', cases: [{ args: [42], returns: '42' }] };
  const result = compareInventory(plan, ['run', 'force', 'again'].map(name => ({ ...row, name })));
  assert.equal(result.matched, 3);
  assert.deepEqual(result.outcomes.matched.map(c => c.source.path), Array(3).fill(row.handler));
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

test('shared source can meet one expectation and contradict another without changing the plan', () => {
  const plan = planReview(snapshot);
  const row = { entry: 'cli.ts', handler: 'worker.ts' };
  const source = { path: 'worker.ts', start: 1, end: 1 };
  const comparison = compareInventory(plan, [
    { ...row, name: 'show', returns: 'résumé' },
    { ...row, name: 'preview', returns: 'summary' },
  ]);
  assert.equal(comparison.matched, 2);
  assert.deepEqual(comparison.outcomes, {
    matched: [{ entry: 'cli.ts', name: 'show', expected: 'résumé', actual: 'résumé', source }],
    mismatched: [{ entry: 'cli.ts', name: 'preview', expected: 'summary', actual: 'résumé', source }],
    unknown: [],
  });
  assert.deepEqual(plan, planReview(snapshot));
});

test('awaited calls compare the exact target and options separately from returns', () => {
  const files = new Map([
    ['cli.ts', `import { start as step } from './api.js';
const commands = { show: run, preview: run };
async function run(argv) { await step(argv, { enabled: true, count: 0 }); }`],
    ['api.ts', "export { runStep as start } from './steps.js';"],
    ['steps.ts', 'export async function runStep(argv, options) {}'],
  ]);
  const input = { ...snapshot, files };
  const plan = planReview(input, { evidence: true });
  const row = { entry: 'cli.ts', handler: 'cli.ts', name: 'show' };
  const expected = { from: 'steps.ts', name: 'runStep', options: { count: -0, enabled: true } };
  const actual = { ...expected, options: { enabled: true, count: 0 } };
  const result = compareInventory(plan, [
    { ...row, awaits: expected, returns: null },
    { ...row, name: 'preview', awaits: { ...expected, options: { enabled: true } } },
  ]);
  assert.equal(result.matched, 2);
  assert.deepEqual(result.outcomes.unknown.map(check => check.name), ['show']);
  assert.deepEqual(result.calls.matched.map(check => check.name), ['show']);
  assert.deepEqual(result.calls.mismatched.map(check => check.name), ['preview']);
  assert.deepEqual(plan.evidence, [
    { path: 'cli.ts', start: 1, end: 3, text: files.get('cli.ts') },
    { path: 'api.ts', start: 1, end: 1, text: files.get('api.ts') },
    { path: 'steps.ts', start: 1, end: 1, text: files.get('steps.ts') },
  ]);
  for (const change of [
    { from: 'other.ts' }, { name: 'wrong' }, { options: { count: '0', enabled: true } },
    { options: { ...expected.options, extra: null } }, { options: {} },
  ]) {
    const { calls } = compareInventory(plan, [{ ...row, awaits: { ...expected, ...change } }]);
    assert.deepEqual(calls.mismatched.map(check => check.actual), [actual]);
  }
  const wrong = compareInventory(plan, [{ ...row, handler: 'other.ts', awaits: expected }]);
  assert.equal(wrong.calls.unknown[0].reason, 'Wrong handler path');
  assert.deepEqual(plan, planReview(input, { evidence: true }));
});

test('multiline helper evidence includes the export through its name without the body', () => {
  for (const header of ['export async function\nstep(argv, options) {', 'export const\nstep = (argv, options) => {']) {
    const files = new Map([
      ['cli.ts', "import { step } from './steps.js'; const commands = { run: async x => await step(x, {}) };"],
      ['steps.ts', header + '\n  return other();\n}'],
    ]);
    const plan = planReview({ ...snapshot, files }, { evidence: true });
    const source = { path: 'steps.ts', start: 1, end: 2 };
    assert.deepEqual(plan.operations[0].callEvidence.exportSource, source);
    assert.deepEqual(plan.evidence.find(block => block.path === source.path), { ...source, text: header });
  }
});

test('awaited calls require the correct handler and evidence of a supported call', () => {
  const plan = planReview(snapshot);
  const awaits = { from: 'steps.ts', name: 'runStep', options: {} };
  const row = { entry: 'cli.ts', handler: 'worker.ts', name: 'show' };
  assert.equal('calls' in compareInventory(plan, [row]), false);
  const { calls } = compareInventory(plan, [
    { ...row, awaits }, { ...row, awaits, name: 'preview', handler: 'wrong.ts' }, { ...row, awaits, name: 'absent' },
  ]);
  assert.deepEqual(calls.matched, []);
  assert.deepEqual(calls.mismatched, []);
  assert.deepEqual(calls.unknown.map(c => c.name), ['show', 'preview', 'absent']);
  assert.ok(calls.unknown.every(c => c.reason));
  assert.deepEqual(calls.unknown.map(c => c.expected), [awaits, awaits, awaits]);
});

test('invalid awaited call expectations fail even for a missing command', () => {
  const plan = planReview(snapshot);
  const row = { entry: 'cli.ts', name: 'missing', handler: 'worker.ts' };
  const target = { from: 'steps.ts', name: 'runStep', options: {} };
  const invalidOptions = [
    null, [], new Date(), { key: {} }, { key: [] }, { key: Infinity }, { key: Number.MAX_SAFE_INTEGER + 1 },
    JSON.parse('{"__proto__":"anything"}'),
  ];
  for (const awaits of [
    null, [], {}, { ...target, from: ' ' }, { ...target, name: 1 }, { ...target, option: {} },
    ...invalidOptions.map(options => ({ ...target, options })),
  ]) {
    assert.throws(() => compareInventory(plan, [{ ...row, awaits }]), /awaits|Unexpected field/);
  }
});

test('a requested outcome needs the right handler and a supported return', () => {
  const files = new Map([['cli.js', 'const commands = { wrong: () => true, dynamic: () => compute(), legacy: () => true };']]);
  const plan = planReview({ ...snapshot, files });
  const row = { entry: 'cli.js', handler: 'cli.js', returns: true };
  const result = compareInventory(plan, [
    { ...row, name: 'missing' }, { ...row, name: 'wrong', handler: 'other.js' },
    { ...row, name: 'dynamic' }, { entry: 'cli.js', name: 'legacy', handler: 'cli.js' },
  ]);
  assert.equal(result.matched, 2);
  assert.equal(result.missing.length, 1);
  assert.equal(result.mismatched.length, 1);
  assert.deepEqual(result.outcomes.matched, []);
  assert.deepEqual(result.outcomes.mismatched, []);
  assert.deepEqual(result.outcomes.unknown.map(row => row.name), ['missing', 'wrong', 'dynamic']);
  assert.ok(result.outcomes.unknown.every(row => row.expected === true && row.reason));
});

test('returns distinguishes omitted values, null and falsy primitives without coercion', () => {
  const files = new Map([['cli.js', "const commands = { a: () => false, b: () => 0, c: () => '', d: () => null };"]]);
  const plan = planReview({ ...snapshot, files });
  const row = { entry: 'cli.js', handler: 'cli.js', name: 'a' };
  const { outcomes } = compareInventory(plan, [
    { ...row, returns: 0 }, { ...row, name: 'b', returns: '0' },
    { ...row, name: 'c', returns: '' }, { ...row, name: 'd', returns: null },
  ]);
  assert.deepEqual(outcomes.matched.map(check => check.actual), ['', null]);
  assert.deepEqual(outcomes.mismatched.map(check => check.actual), [false, 0]);
  for (const returns of [{}, [], undefined, Infinity]) {
    assert.throws(() => compareInventory(plan, [{ ...row, returns }]), /returns/);
  }
});

test('rounding two different integers to one JavaScript number cannot earn a match', () => {
  const files = new Map([['cli.js', 'const commands = { count: () => 9007199254740992 };']]);
  const plan = planReview({ ...snapshot, files });
  const row = { entry: 'cli.js', handler: 'cli.js', name: 'count' };
  const returns = JSON.parse('9007199254740993');
  assert.throws(() => compareInventory(plan, [{ ...row, returns }]), /safe integer/);
  assert.equal(compareInventory(plan, [{ ...row, returns: 1 }]).outcomes.unknown.length, 1);
});

test('cases preserve primitive types and keep shared handlers independent of their inputs', () => {
  const files = new Map([['cli.js', `const show = x => String(x);
const commands = { show, preview: show, echo: (first, second) => second };`]]);
  const input = { ...snapshot, files };
  const plan = planReview(input, { evidence: true });
  const row = { entry: 'cli.js', handler: 'cli.js' };
  const result = compareInventory(plan, [
    { ...row, name: 'show', cases: [{ args: [null], returns: 'null' }, { args: [false], returns: 'false' }] },
    { ...row, name: 'preview', cases: [{ args: [false], returns: false }] },
    { ...row, name: 'echo', cases: [{ args: [1, ''], returns: '' }, { args: [2, null], returns: null }] },
  ]);
  assert.equal(result.matched, 3);
  assert.deepEqual(result.outcomes.matched.map(c => c.actual), ['null', 'false', '', null]);
  assert.deepEqual(result.outcomes.mismatched, [{
    entry: row.entry, name: 'preview', args: [false], expected: false, actual: 'false',
    source: { path: row.entry, start: 1, end: 1 },
  }]);
  assert.deepEqual(result.outcomes.unknown, []);
  assert.deepEqual(plan, planReview(input, { evidence: true }));
});

test('a var loop can replace a handler before registration and invalidate all its return cases', () => {
  const row = { entry: 'cli.js', handler: 'cli.js', name: 'show' };
  const files = new Map([[row.entry, `var show = value => String(value);
for (var show of [() => 'busy']) {}
const commands = { show };`]]);
  const plan = planReview({ ...snapshot, files });
  const result = compareInventory(plan, [{ ...row, cases: [{ args: [42], returns: '42' }] }]);
  assert.deepEqual(result.outcomes.matched, []);
  assert.deepEqual(result.outcomes.mismatched, []);
  assert.equal(result.outcomes.unknown.length, 1);
  assert.equal(result.matched, 0);
  assert.match(plan.gaps[0].reason, /Unresolved handler/);
});

test('absent inputs and unresolved or incorrect handlers leave each requested case unknown', () => {
  const files = new Map([['cli.js', 'const commands = { show: x => String(x), echo: x => x };']]);
  const plan = planReview({ ...snapshot, files });
  const row = { entry: 'cli.js', handler: 'cli.js', name: 'show' };
  const cases = [{ args: [], returns: 'undefined' }, { args: ['x'], returns: 'x' }];
  const { outcomes } = compareInventory(plan, [
    { ...row, cases }, { ...row, name: 'missing', cases },
    { ...row, name: 'echo', handler: 'elsewhere.js', cases },
  ]);
  assert.deepEqual(outcomes.matched.map(c => c.args), [['x']]);
  assert.deepEqual(outcomes.mismatched, []);
  assert.deepEqual(outcomes.unknown.map(c => [c.name, c.args]), [
    ['show', []], ['missing', []], ['missing', ['x']], ['echo', []], ['echo', ['x']],
  ]);
  const withoutInputs = compareInventory(plan, [{ ...row, returns: 'undefined' }]);
  assert.match(withoutInputs.outcomes.unknown[0].reason, /argument/);
});

test('invalid or conflicting cases cannot silently become successful wiring checks', () => {
  const plan = planReview(snapshot);
  const row = { entry: 'cli.ts', name: 'show', handler: 'worker.ts' };
  const example = { args: [1], returns: '1' };
  for (const cases of [null, [], {}, [null], [{}], [{ args: [] }], [example, { ...example, returns: 1 }]]) {
    assert.throws(() => compareInventory(plan, [{ ...row, cases }]), /cases|case|returns/);
  }
  for (const bad of [null, 1, [{}], [[]], [Number.MAX_SAFE_INTEGER + 1], [Infinity]]) {
    assert.throws(() => compareInventory(plan, [{ ...row, cases: [{ args: bad, returns: 0 }] }]), /args/);
  }
  assert.throws(() => compareInventory(plan, [{ ...row, returns: '1', cases: [example] }]), /returns or cases/);
  assert.throws(() => compareInventory(plan, [{ ...row, ...example }]), /args/);
  assert.throws(() => compareInventory(plan, [{ ...row, case: [example] }]), /Unexpected.*case/);
  assert.throws(() => compareInventory(plan, [{ ...row, cases: [{ ...example, return: 1 }] }]), /Unexpected.*return/);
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
