import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverCommands } from '../src/commands.mjs';

test('every documented registry spelling reaches the parser', () => {
  for (const name of ['commands', 'routes', 'verbs', 'commandTable', 'commandRoutes', 'COMMAND_TABLE', 'COMMAND_ROUTES']) {
    const files = new Map([['cli.js', 'const ' + name + ' = { run() {} };']]);
    assert.equal(discoverCommands(files).commands[0]?.name, 'run', name);
  }
});

test('tuple rows preserve declaration and local or imported handler spans', () => {
  const path = 'src/cli.ts';
  const files = new Map([
    [path, `import { action as perform } from './handlers.js';
function local() {
  return 42;
}
const next = () => true;
export const COMMAND_ROUTES: readonly unknown[] = [
  ['any-name', local, true],
  ['elsewhere',
   perform],
  ['more', next],
] as const;`],
    ['src/handlers.ts', `const run = () => {
  return 'done';
};
export { run as action };`],
  ]);
  assert.deepEqual(discoverCommands(files), {
    commands: [
      { name: 'any-name', declaration: { path, start: 7, end: 7 }, handler: { path, start: 2, end: 4 },
        returnEvidence: { value: 42, source: { path, start: 3, end: 3 } } },
      { name: 'elsewhere', declaration: { path, start: 8, end: 9 },
        handler: { path: 'src/handlers.ts', start: 1, end: 3 },
        returnEvidence: { value: 'done', source: { path: 'src/handlers.ts', start: 2, end: 2 } } },
      { name: 'more', declaration: { path, start: 10, end: 10 }, handler: { path, start: 5, end: 5 },
        returnEvidence: { value: true, source: { path, start: 5, end: 5 } } },
    ],
    gaps: [],
  });
});

test('direct returns use the registered function even when several share a line', () => {
  const files = new Map([['cli.ts', `const commands = {
    a() { return false; }, b: () => (0 as const), c: function () { return null; },
    d: () => '', e: () => (-1_200 satisfies number), f: () => \`ok\`,
  };`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(gaps, []);
  assert.deepEqual(commands.map(c => c.returnEvidence.value), [false, 0, null, '', -1200, 'ok']);
});

test('an indirect, conditional or deferred result leaves a reason instead of a value', () => {
  const files = new Map([['cli.js', `const commands = {
    async later() { return true; }, *stream() { return true; },
    branch(flag) { if (flag) return true; return false; },
    nested() { function inner() { return true; } },
    newline() { return
      true; },
    factory: () => make(true), conditional: x => x ? true : false,
    fallback: (x = make()) => true, destructure: ({ x }) => true,
    overflow: () => 1e999, bigint: () => 1n,
  };`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(gaps, []);
  assert.equal(commands.length, 11);
  for (const { name, returnEvidence } of commands) {
    assert.ok(returnEvidence.reason, name);
    assert.equal('value' in returnEvidence, false, name);
  }
});

test('a single awaited call preserves the forwarded parameter, imported binding and literal options', () => {
  const files = new Map([
    ['cli.ts', "import { go } from './src/go.js'; const commands = { go };"],
    ['src/go.ts', `import { step as start } from './api.js';
export const go = async (args: string[]) => await start(args, {
  mode: 'run', retry: false, count: -2, limit: null,
} as const);`],
    ['src/api.ts', "export { send as step } from './steps.js';"],
    ['src/steps.ts', 'async function deliver(args, options) {}\nexport { deliver as send };'],
  ]);
  const { commands, gaps } = discoverCommands(files, 'cli.ts');
  assert.deepEqual(gaps, []);
  assert.match(commands[0].returnEvidence.reason, /Async/);
  assert.deepEqual(commands[0].callEvidence, {
    source: { path: 'src/go.ts', start: 2, end: 4 },
    importSource: { path: 'src/go.ts', start: 1, end: 1 },
    exportSource: { path: 'src/steps.ts', start: 2, end: 2 },
    reExports: [{ path: 'src/api.ts', start: 1, end: 1 }],
    value: { from: 'src/steps.ts', name: 'send', options: { mode: 'run', retry: false, count: -2, limit: null } },
  });
});

test('a broken helper leaves the call unknown without invalidating the command registration', () => {
  const files = new Map([
    ['cli.ts', "import { step } from './worker.js'; const commands = { go: async x => await step(x, {}) };"],
    ['worker.ts', 'export function step( {{{}'],
  ]);
  const { commands, gaps } = discoverCommands(files, 'cli.ts');
  assert.deepEqual(gaps, []);
  assert.equal(commands[0].handler.path, 'cli.ts');
  assert.ok(commands[0].callEvidence.reason);
  files.set('other.ts', "import { step } from './worker.js'; const commands = { step };");
  const all = discoverCommands(files);
  assert.ok(all.gaps.some(gap => gap.path === 'worker.ts'));
  assert.equal(all.commands[1].handler, null);
});

test('a conditional, shadowed or dynamic call cannot establish an awaited delegation', () => {
  for (const handler of [
    'async args => { if (ok) await step(args, {}); }',
    'async args => { await step(args, {}); await other(args); }',
    'async args => step(args, {})',
    'async step => await step(step, {})',
    'async function step(args) { await step(args, {}); }',
    'async args => await step?.(args, {})',
    'async args => await step(other, {})',
    'async args => await step(args, {}, extra)',
    'async args => await step(args, { mode: "run", ...extra })',
    'async args => await step(args, { mode: "run", mode: "stop" })',
    'async args => await step(args, { [key]: 1 })',
    'async args => await step(args, { __proto__: null })',
    'async args => await step(args, { count: 9007199254740992 })',
    'async args => await missing(args, {})',
    'async args => await renamed(args, {})',
  ]) {
    const files = new Map([
      ['cli.ts', `import { step, absent as renamed } from './worker.js';
const commands = { go: ${handler} };`],
      ['worker.ts', 'export function step(args, options) {}'],
    ]);
    const { commands, gaps } = discoverCommands(files);
    assert.deepEqual(gaps, [], handler);
    assert.ok(commands[0].callEvidence?.reason, handler);
    assert.equal(commands[0].callEvidence.value, undefined, handler);
  }
});

test('parameter evidence records the position and conversion before any inventory is read', () => {
  const path = 'cli.ts';
  const files = new Map([[path, `const commands = {
    echo: (unused, value) => (value as string),
    show(value) {
      return String(
        value
      );
    },
    preview: x => String(x),
  };`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(gaps, []);
  assert.deepEqual(commands.map(c => c.returnEvidence), [
    { argumentIndex: 1, source: { path, start: 2, end: 2 } },
    { argumentIndex: 0, conversion: 'String', source: { path, start: 4, end: 6 } },
    { argumentIndex: 0, conversion: 'String', source: { path, start: 8, end: 8 } },
  ]);
});

test('a shadowed or reassigned String cannot supply a standard conversion', () => {
  for (const binding of [
    'const String = custom;', 'function String(value) { return false; }',
    "import { convert as String } from 'custom';", 'const { String } = custom;',
    'String = custom;', "globalThis['String'] = custom;",
    "Reflect.set(globalThis, 'String', custom);",
    "Object.defineProperty(globalThis, 'String', { value: custom });",
    "Object.assign(globalThis, { 'String': custom });",
  ]) {
    const files = new Map([['cli.js', 'const commands = { show: x => String(x) };\n' + binding]]);
    const { commands, gaps } = discoverCommands(files);
    assert.deepEqual(gaps, []);
    assert.match(commands[0].returnEvidence.reason, /String/, binding);
  }
});

test('only a single direct argument with a known position can supply a conversion', () => {
  // Keep shadows isolated so they cannot mask another unsupported expression.
  for (const handler of [
    '(...x) => String(x)', '(x, x) => x', 'function (this: object, x: number) { return String(x); }',
    '(String, x) => String(x)', 'x => String(y)', 'x => custom(x)', 'x => String(x + 1)',
    'x => String(x, 1)', 'x => String?.(x)',
  ]) {
    const files = new Map([['cli.ts', 'const commands = { show: ' + handler + ' };']]);
    const { commands, gaps } = discoverCommands(files);
    assert.deepEqual(gaps, []);
    assert.ok(commands[0].returnEvidence.reason, handler);
  }
});

test('static object keys, shorthand, methods and inline arrows resolve without evaluating code', () => {
  const files = new Map([['main.js', `function start() {}
const commandTable = {
  start,
  'run-now': start,
  finish() {},
  stop: () => {},
};
// const commands = [['fake', start]];
const custom = [['ignored', start]];`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(gaps, []);
  assert.deepEqual(commands.map(c => [c.name, c.handler.start]), [
    ['start', 1], ['run-now', 1], ['finish', 5], ['stop', 6],
  ]);
});

test('ambiguous names lose handler credit across tables in one dispatcher', () => {
  const { commands, gaps } = discoverCommands(new Map([
    ['one.js', "const verbs = [['same', () => 1]];\nconst routes = { same: () => 2 };"],
  ]));
  assert.deepEqual(commands.map(c => [c.name, c.handler]), [['same', null], ['same', null]]);
  assert.ok(commands.every(c => !c.returnEvidence));
  assert.deepEqual(gaps.map(g => g.line), [1, 2]);
  for (const gap of gaps) assert.match(gap.reason, /duplicate.*same/i);
});

test('independent dispatchers may reuse verbs and an entry filter retains handler sources', () => {
  const files = new Map([
    ['src/one.ts', "import { run } from './two.js';\nconst commands = [['same', run]];"],
    ['src/two.ts', 'export function run() {}\nconst routes = { same: () => 2 };'],
  ]);
  const all = discoverCommands(files);
  assert.deepEqual(all.gaps, []);
  assert.deepEqual(all.commands.map(c => [c.declaration.path, c.handler.path, c.handler.start]), [
    ['src/one.ts', 'src/two.ts', 1], ['src/two.ts', 'src/two.ts', 2],
  ]);
  assert.deepEqual(discoverCommands(files, 'src/one.ts'), { commands: [all.commands[0]], gaps: [] });
  assert.deepEqual(discoverCommands(files, 'src/none.ts'), { commands: [], gaps: [] });
});

test('ambient declarations do not register commands', () => {
  const files = new Map([
    ['src/types.d.ts', 'export const commands: string[];'],
    ['src/main.ts', 'declare const routes: unknown;'],
  ]);
  assert.deepEqual(discoverCommands(files), { commands: [], gaps: [] });
});

test('unsupported rows, absent handlers and inaccessible imports produce gaps', () => {
  const files = new Map([
    ['src/cli.ts', `import { hidden } from './other.js';
const commands = [
  [dynamic, hidden],
  ...otherRows,
  ['absent'],
  ['unknown', hidden],
  ['computed', factory()],
];
const routes = { [key]: hidden };
const verbs = build();`],
    ['src/other.ts', 'function hidden() {}'],
  ]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(commands.map(c => [c.name, c.handler]), [
    ['absent', null], ['unknown', null], ['computed', null],
  ]);
  assert.deepEqual(gaps.map(g => g.line).sort((a, b) => a - b), [3, 4, 5, 6, 7, 9, 10]);
  assert.match(gaps.find(g => g.line === 9).reason, /computed/i);
  assert.match(gaps.find(g => g.line === 4).reason, /unsupported/i);
});

test('parser recovery cannot award credit to a broken registry', () => {
  const { commands, gaps } = discoverCommands(new Map([
    ['broken.ts', "const commands = [['partial', () => true]"],
  ]));
  assert.deepEqual(commands, []);
  assert.ok(gaps.some(g => g.path === 'broken.ts' && g.line === 1));
});

test('explicit JavaScript imports cite the committed runtime file beside TS sources and declarations', () => {
  for (const [runtime, other] of [['run.js', 'run.d.ts'], ['run.js', 'run.ts'], ['run.mjs', 'run.mts']]) {
    const files = new Map([
      ['src/bin/cli.mjs', "import { run } from '../" + runtime + "';\nconst commands = { run };"],
      ['src/' + runtime, 'export function run() { return 1; }'],
      ['src/' + other, 'export function run() { return 2; }'],
    ]);
    const { commands, gaps } = discoverCommands(files);
    assert.deepEqual(gaps, []);
    assert.equal(commands[0].handler.path, 'src/' + runtime);
  }
});

test('named re-exports use the forwarding file for resolution and never substitute a local homonym', () => {
  const files = new Map([
    ['cli.ts', "import { go } from './sub/api.js'; const commands = { go };"],
    ['sub/api.js', "const run = () => 'local'; export { run as go } from './worker.js';"],
    ['sub/worker.js', "export const run = () => 'right';"],
    ['sub/worker.ts', "export const run = () => 'wrong';"],
  ]);
  const { commands, gaps } = discoverCommands(files, 'cli.ts');
  assert.deepEqual(gaps, []);
  assert.equal(commands[0].handler.path, 'sub/worker.js');
  assert.equal(commands[0].returnEvidence.value, 'right');
});

test('a separately imported and exported alias cites both statements', () => {
  const files = new Map([
    ['cli.ts', "import { go } from './api.js'; const commands = { go };"],
    ['api.ts', "export { local as go };\nimport { run as local } from './worker.js';"],
    ['worker.ts', 'export const run = () => true;'],
  ]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(gaps, []);
  assert.deepEqual(commands[0].reExports, [
    { path: 'api.ts', start: 1, end: 1 }, { path: 'api.ts', start: 2, end: 2 },
  ]);
  assert.equal(commands[0].handler.path, 'worker.ts');
});

test('ambiguous, cyclic and unsupported re-exports cannot earn handler credit', () => {
  const forward = "export { run as go } from './worker.js';";
  const split = "import { run } from './worker.js'; export { run as go };";
  for (const text of [
    forward + ' export function go() {}',
    'export function go() {} ' + forward,
    forward + " export { run as go } from './other.js';",
    forward + " export { run as go } from 'external';",
    forward + ' export const go = factory();',
    forward + ' export const { nested: [go] } = other;',
    forward + " export * as go from './other.js';",
    split + " import * as run from './other.js';",
    split + " import run from './other.js';",
    split + ' const run = factory();',
    "export { loop as go } from './cycle.js';",
    "export { run as go } from './missing.js';",
    "export { absent as go } from './worker.js';",
    "export type { run as go } from './worker.js';",
    "export { type run as go } from './worker.js';",
    "export * from './worker.js';",
    "export { run as go } from './reassigned.js';",
  ]) {
    const files = new Map([
      ['cli.ts', "import { go } from './api.js'; const commands = { go };"],
      ['api.ts', text],
      ['cycle.ts', "export { go as loop } from './api.js';"],
      ['worker.ts', "export const run = () => 'ready', go = () => 'ready';"],
      ['other.ts', "export const run = () => 'other';"],
      ['reassigned.ts', "export let run = () => 'ready'; run = other;"],
    ]);
    const { commands, gaps } = discoverCommands(files);
    assert.equal(commands[0].handler, null, text);
    assert.match(gaps[0].reason, /Unresolved handler/, text);
  }
});

test('reassigned local and exported functions cannot supply stale handler evidence', () => {
  const files = new Map([
    ['cli.js', "import { other } from './workers.js';\nlet go = () => 1;\ngo = () => 2;\nconst commands = { go, other, ok() {} };"],
    ['workers.js', 'export function other() {}\nif (enabled) other = replacement;'],
  ]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(commands.map(c => [c.name, c.handler?.path]), [
    ['go', undefined], ['other', undefined], ['ok', 'cli.js'],
  ]);
  assert.deepEqual(gaps.map(g => g.reason), ['Unresolved handler for "go"', 'Unresolved handler for "other"']);
});

test('direct writes only invalidate the named entries of the affected object registry', () => {
  const path = 'src/cli.ts';
  const files = new Map([[path, `const ready = () => 'ready';
export const COMMAND_ROUTES = { show: ready, preview: ready, status: ready };
const verbs = { keep: ready };
if (enabled) COMMAND_ROUTES['show'] = other;
function disable() { delete (COMMAND_ROUTES as any).preview; }
COMMAND_ROUTES.help = other;
verbs.status = other;`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(commands.map(c => [c.name, c.handler?.path, c.returnEvidence?.value]), [
    ['show', undefined, undefined], ['preview', undefined, undefined],
    ['status', path, 'ready'], ['keep', path, 'ready'],
  ]);
  assert.deepEqual(gaps.map(g => [g.path, g.line]), [[path, 4], [path, 5]]);
  assert.match(gaps[0].reason, /show/);
  assert.match(gaps[1].reason, /preview/);
});

test('literal write keys use the JavaScript property name', () => {
  const files = new Map([['cli.js', `const commands = {
  true: () => 1, false: () => 2, null: () => 3, '-1': () => 4, '0': () => 5,
  '16': () => 6, '-20': () => 7, '3': () => 8, '1': () => 9, keep: () => 10,
};
delete commands[true];
commands[false] = replacement;
delete commands[null];
commands[-1] = replacement;
delete commands[-0];
commands[0x10n] = replacement;
delete commands[-20n];
commands[+3] = replacement;
function local(commands) { delete commands[1n]; }
delete commands[other];`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(commands.filter(c => c.handler).map(c => c.name), ['1', 'keep']);
  assert.deepEqual(gaps.map(g => g.line), [5, 6, 7, 8, 9, 10, 11, 12]);
});

test('a default parameter sees outer bindings before the function body scope', () => {
  const registry = "export const commands = { status: () => 'ready' };\n";
  for (const body of ['const commands = {};', 'var commands = {};', 'function commands() {}']) {
    const write = `function clear(a = delete commands.status) { ${body} } clear();`;
    const { commands, gaps } = discoverCommands(new Map([['cli.js', registry + write]]));
    assert.equal(commands[0].handler, null, body);
    assert.deepEqual(gaps.map(g => g.line), [2], body);
  }
  const local = `function outer(commands) {
  function clear(a = delete commands.status) { function commands() {} }
  clear();
}
outer({});
function local(commands, a = delete commands.status) {}
local({});
const named = function commands(a = delete commands.status) { function commands() {} };
named();`;
  const result = discoverCommands(new Map([['cli.js', registry + local]]));
  assert.deepEqual(result.gaps, []);
  assert.equal(result.commands[0].returnEvidence.value, 'ready');
});

test('writes to shadowed registries and reads of command properties preserve the handler', () => {
  const source = `const commands = { go: () => true };
function local(commands) { delete commands.go; }
{ const commands = {}; commands['go'] = replacement; }
const copy = commands.go;
delete ({ copy: commands.go });
other.go = commands.go;`;
  for (const path of ['cli.js', 'cli.TS']) {
    const { commands, gaps } = discoverCommands(new Map([[path, source]]));
    assert.deepEqual(gaps, []);
    assert.equal(commands[0].handler.path, path);
    assert.equal(commands[0].returnEvidence.value, true);
  }
});

test('TypeScript non-null assertions cannot hide writes to a registry entry', () => {
  const files = new Map([['cli.ts', `const commands = { a: () => 1, b: () => 2, c: () => 3 };
delete (commands.a!);
commands!['b'] = replacement;
delete commands['c'!];`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(commands.map(c => c.handler), [null, null, null]);
  assert.deepEqual(gaps.map(g => g.line), [2, 3, 4]);
});

test('writes through destructuring and loop targets invalidate only the assigned bindings', () => {
  const files = new Map([['cli.js', `let status = () => true, other = () => 1, loop = () => 2;
const keep = () => 3;
({ status } = { status: () => false });
[{ keep: other }] = replacements;
for (loop of handlers) {}
const commands = { status, other, loop, keep };`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(commands.map(c => c.returnEvidence?.value), [undefined, undefined, undefined, 3]);
  assert.equal(gaps.length, 3);
});

test('var writes reuse the module binding, including within blocks and binding patterns', () => {
  for (const write of [
    'for (var go in values) {}',
    'for (var { task: [go] } of values) {}',
    'var go = replacement;',
    'if (enabled) { var { task: go } = value; }',
    'for (var [, go] = values; enabled;) {}',
  ]) {
    const files = new Map([['cli.js', "var go = () => 'ready'; " + write + ' const commands = { go };']]);
    const { commands, gaps } = discoverCommands(files);
    assert.equal(commands[0].handler, null, write);
    assert.match(gaps[0].reason, /Unresolved handler/);
  }
});

test('a bare var declaration and separate scopes preserve the original handler', () => {
  const files = new Map([['cli.js', `var go = () => 'ready';
var go;
for (let go of values) {}
for (const { go } of values) {}
function local() { var go = replacement; }
class Example { static { var go = replacement; } }
const commands = { go };`]]);
  const { commands, gaps } = discoverCommands(files);
  assert.deepEqual(gaps, []);
  assert.equal(commands[0].returnEvidence.value, 'ready');
});
