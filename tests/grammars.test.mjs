import assert from 'node:assert/strict';
import test from 'node:test';
import { grammarFor, scanGrammar } from '../src/coordinator/grammars.mjs';

async function scan(path, text) {
  const language = grammarFor(path, text);
  const functions = [], expressions = [];
  const gaps = await scanGrammar(language, { path, text }, (kind, start, end, label) => {
    (kind === 'function' ? functions : expressions).push({ start, end, label });
  });
  return { functions, expressions, gaps };
}

test('detects script interpreters and leaves other formats to their inventory', () => {
  assert.equal(grammarFor('bin/tool', '#!/usr/bin/env -S python3.12 -u\n'), 'python');
  assert.equal(grammarFor('.husky/pre-commit', '#!/bin/sh\n'), 'bash');
  assert.equal(grammarFor('run.bash', ''), 'bash');
  assert.equal(grammarFor('pkg-1.0-1.rockspec', ''), 'lua');
  assert.equal(grammarFor('module.C', ''), 'cpp');
  assert.equal(grammarFor('bin/tool', '#!/usr/bin/env custom\n'), undefined);
  assert.equal(grammarFor('main.ts', ''), undefined);
  assert.equal(grammarFor('notes', ''), undefined);
});

test('shared header extension uses C unless the source declares C++ constructs', async () => {
  assert.equal(grammarFor('lib.h', '#ifdef __cplusplus\nextern "C" {\n#endif'), 'c');
  for (const text of ['  namespace lib { int f() { return 1; } }',
    'template <class T> T f(T x) { return x; }', 'class Foo { int f() { return 1; } };']) {
    assert.equal(grammarFor('lib.h', text), 'cpp');
    const { functions, gaps } = await scan('lib.h', text);
    assert.deepEqual(gaps, []);
    assert.equal(functions.length, 1);
  }
});

test('pinned grammars enumerate executable bodies, including nested anonymous functions', async () => {
  const examples = [
    ['x.py', 'def read(x):\n  return (lambda y: y + x)(2)\n', 2],
    ['X.java', 'abstract class X { abstract int foo(); static int read(int x) {return x+1;} }', 1],
    ['x.rb', 'def read(xs); xs.map { |x| x + 1 }; end', 2],
    ['x.rs', 'fn read(x: i32) -> i32 { let add = |a| a + 1; add(x) }', 2],
    ['x.go', 'package p\nfunc (t T) read(x int) int { return func() int {return x+1}() }\n', 2],
    ['x.c', 'int *read(int *x) { return x; }', 1],
    ['x.cpp', 'int A::read(int x) { return [](int n) {return n+1;}(x); }', 2],
    ['x.php', '<?php function read($x) { return fn($n) => $n+$x; }', 2],
    ['x.lua', 'local function read(x) return function(n) return n+x end end', 2],
    ['script', '#!/usr/bin/env bash\nread() { echo "$@"; }', 1],
  ];
  for (const [path, text, expected] of examples) {
    const { functions, expressions, gaps } = await scan(path, text);
    assert.deepEqual(gaps, [], String(path));
    assert.equal(functions.length, expected, String(path));
    assert.match(functions[0].label, /read /);
    assert.ok(expressions.length);
  }
});

test('SQL statement offsets survive Unicode, quoted semicolons and a final unterminated statement', async () => {
  const { functions, expressions, gaps } = await scan('suite.sql.in', [
    "SELECT '😀';", 'CREATE OR REPLACE FUNCTION tests.total(i integer) RETURNS integer AS $$',
    '  SELECT i + 1;', '$$ LANGUAGE SQL;', 'SELECT tests.total(1)',
  ].join('\r\n'));
  assert.deepEqual(gaps, []);
  assert.equal(functions.length, 1);
  assert.match(functions[0].label, /tests\.total 2:1-4:15$/);
  assert.deepEqual(expressions.map(e => [e.start, e.end]), [[1, 1], [5, 5]]);
});

test('one physical line retains its separate boolean decision, terms and operands', async () => {
  const { expressions } = await scan('x.py', 'def f(x): return x+1 or x*2');
  const labels = expressions.map(x => x.label);
  assert.ok(labels.includes('boolean_operator 1:18-1:27'));
  assert.ok(labels.includes('binary_operator 1:18-1:20'));
  assert.ok(labels.includes('binary_operator 1:25-1:27'));
  assert.ok(labels.includes('integer 1:27-1:27'));
});

test('coordinates use physical line breaks and UTF-16 offsets after supplementary code points', async () => {
  const { functions, gaps } = await scan('x.c', '/*a\r\nb\rc\u2028d\u2029😀*/int f() {return 1;}');
  assert.deepEqual(gaps, []);
  assert.deepEqual(functions, [{ start: 5, end: 5, label: 'function_definition f 5:5-5:23' }]);
});

test('configuration, markup and styles keep their terms and report embedded script', async () => {
  for (const [path, text] of [['x.toml', 'x = 1'], ['x.json', '{"x":1}'],
    ['x.css', 'p { width: 1px; }'], ['x.html', '<p>OK</p>']]) {
    const { gaps, expressions } = await scan(path, text);
    assert.deepEqual(gaps, []);
    assert.ok(expressions.length);
  }
  const html = await scan('x.html', '<script>function foo(){}</script>');
  assert.match(html.gaps[0], /embedded language/);
});

test('recovered nodes keep diagnostics for both missing tokens and explicit errors', async () => {
  const missing = await scan('bad.py', 'def broken(:\n  return');
  assert.match(missing.gaps[0], /bad.py:1:12-1:12 python missing/);
  const invalid = await scan('bad.py', 'def foo(??): return 1\n');
  assert.match(invalid.gaps[0], /bad.py:1:9-1:10 python parse error/);
  assert.equal(invalid.functions.length, 1);
});
