import assert from 'node:assert/strict';
import test from 'node:test';
import { boundaries } from '../src/coordinator/boundaries.mjs';

const edges = (from, text, ...others) =>
  boundaries([{ path: from, text }, ...others.map(path => ({ path, text: '' }))])
    .map(({ to, line }) => [line, to]);

test('path evidence in arbitrary source and configuration keeps physical line numbers', () => {
  const source = [
    'record = ../settings/prod.rules',
    'run("tasks/sync job.custom")',
    'entry: widgets/view # configuration route',
    'file: ".\\tasks\\sync job.custom"',
    'asset: "/data/samples.txt"',
    'next = "./flow.custom"',
  ].join('\r\n');
  assert.deepEqual(edges('actions/flow.custom', source,
    'settings/prod.rules', 'actions/tasks/sync job.custom', 'widgets/view.lang', 'data/samples.txt'),
    [[1, 'settings/prod.rules'], [2, 'actions/tasks/sync job.custom'], [3, 'widgets/view.lang'],
      [5, 'data/samples.txt']]);
});

test('named imports, package initializers and qualified uses can resolve below a source root', () => {
  const code = 'from pkg.tools import collect\rfrom . import local\u2028from ..other import value\nimport lib.λ';
  assert.deepEqual(edges('src/pkg/start.py', code, 'src/pkg/tools.py', 'src/pkg/local.py',
    'src/other/__init__.py', 'src/lib/λ.py'), [
    [1, 'src/pkg/tools.py'], [2, 'src/pkg/local.py'], [3, 'src/other/__init__.py'], [4, 'src/lib/λ.py'],
  ]);
  assert.deepEqual(edges('app/Main.java', 'import org.app.Factory;\norg.app.Runner.go();',
    'src/main/java/org/app/Factory.java', 'src/main/java/org/app/Runner.java'),
    [[1, 'src/main/java/org/app/Factory.java'], [2, 'src/main/java/org/app/Runner.java']]);
  assert.deepEqual(edges('src/bin/start.rs', 'use crate::parsing::parse;\nuse super::storage::close;',
    'src/parsing/mod.rs', 'src/storage.rs'), [[1, 'src/parsing/mod.rs'], [2, 'src/storage.rs']]);
});

test('package initializers and separately imported children are all candidate interactions', () => {
  assert.deepEqual(edges('pkg/entry.py', 'from . import (run as run_task, load)',
    'pkg/run.py', 'pkg/load.py', 'pkg/__init__.py'),
    [[1, 'pkg/__init__.py'], [1, 'pkg/load.py'], [1, 'pkg/run.py']]);
  assert.deepEqual(edges('root.custom', 'loader: ./tasks/', 'tasks/index.custom'),
    [[1, 'tasks/index.custom']]);
});

test('quoted imports resolve siblings, index entries and source aliases without inferring external files', () => {
  const code = [
    'import { make } from "./nested";',
    'export { send } from "../api/send.js";',
    'const same = require("./nested/index");',
    'import "./missing";',
    'import "../../outside";',
  ].join('\n');
  assert.deepEqual(edges('src/client.ts', code, 'src/nested/index.ts', 'api/send.ts', 'outside.js'),
    [[1, 'src/nested/index.ts'], [2, 'api/send.ts']]);
  assert.deepEqual(edges('src/io.c', '#include "types.h"\n#include <lib/file.h>', 'src/types.h', 'lib/file.h'),
    [[1, 'src/types.h'], [2, 'lib/file.h']]);
});

test('ambiguous aliases, ordinary prose and unrelated symbols do not invent dependencies', () => {
  const code = [
    'Read about configuration in settings.py and readme.txt.',
    'Names like package.tools or "tools" refer to several things.',
    'Details about "settings.py" appear elsewhere.',
    'use tools for running your job',
    'from object to collection',
    'object.method();',
    'import package.tools',
    'require("./parser")',
    'import unrelated',
    '// import "./parser.ts"',
    '# from package import conflict',
  ].join('\n');
  assert.deepEqual(edges('client/main', code, 'client/parser.ts', 'client/parser.py', 'settings.py',
    'readme.txt', 'object.py', 'tools.py', 'a/package/tools.py', 'b/package/tools.py', 'package/conflict.py',
    'unrelated.py', 'client/unrelated.py'), []);
});

test('one deterministic first witness per directed pair, even for cycles and same-line references', () => {
  const files = [
    { path: 'b', text: 'source a\nsource a' },
    { path: 'a', text: 'require("c"); require("b");\nrequire("b");' },
    { path: 'c', text: '' },
  ];
  assert.deepEqual(boundaries(files), [
    { from: 'a', to: 'b', line: 1 }, { from: 'a', to: 'c', line: 1 }, { from: 'b', to: 'a', line: 1 },
  ]);
  assert.deepEqual(boundaries(files), boundaries([...files].reverse()));
  assert.equal(files[0].path, 'b');
});
