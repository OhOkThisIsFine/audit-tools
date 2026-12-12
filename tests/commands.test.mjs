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
      { name: 'any-name', declaration: { path, start: 7, end: 7 }, handler: { path, start: 2, end: 4 } },
      { name: 'elsewhere', declaration: { path, start: 8, end: 9 },
        handler: { path: 'src/handlers.ts', start: 1, end: 3 } },
      { name: 'more', declaration: { path, start: 10, end: 10 }, handler: { path, start: 5, end: 5 } },
    ],
    gaps: [],
  });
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
