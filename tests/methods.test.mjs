import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { audit } from '../src/methods.mjs';

const { cases } = JSON.parse(readFileSync(new URL('../examples/benchmark.json', import.meta.url), 'utf8'));
const sample = id => cases.find(c => c.id === id);
const total = (path, field, line = 2) => ({ claim: `Total omits ${field}.`, evidence: [{ path, line }] });

test('both methods find the cross-file omission and agree on its fix without a key', () => {
  for (const method of ['file-first', 'operation-first']) {
    assert.deepEqual(audit(method, sample('report-before')), {
      findings: [total('totals.ts', 'pending')], unresolved: [],
    });
    assert.deepEqual(audit(method, sample('report-after')), { findings: [], unresolved: [] });
  }
});

test('only file discovery reaches the unregistered utility', () => {
  assert.deepEqual(audit('file-first', sample('utility-before')).findings, [total('summary.ts', 'paused')]);
  assert.deepEqual(audit('file-first', sample('utility-after')), { findings: [], unresolved: [] });
  for (const id of ['utility-before', 'utility-after']) {
    const { findings, unresolved } = audit('operation-first', sample(id));
    assert.deepEqual(findings, []);
    assert.match(unresolved[0], /registry/);
  }
});

test('operation discovery respects handler boundaries and shared handlers', () => {
  const input = { files: [{ path: 'dashboard.ts', text: [
    'function other(b: { north: number, south: number }) { return b.north; }',
    'function stats(a: { x: number, y: number, z: number }) {',
    '  return (a.z + a.x);',
    '}',
    'export const routes = { run: stats, show: stats };',
    'throw Error("never run");',
  ].join('\r\n') }] };
  const expected = total('dashboard.ts', 'y', 3);
  assert.deepEqual(audit('operation-first', input).findings, [expected]);
  assert.deepEqual(audit('file-first', input).findings, [total('dashboard.ts', 'south', 1), expected]);
});

test('unregistered functions sharing a source line with a handler stay out of operation discovery', () => {
  const text = 'function other(a:{x:number,y:number}){return a.x;} ' +
    'function good(a:{x:number,y:number}){return a.x+a.y;} const commands={good};';
  const input = { files: [{ path: 'one.ts', text }] };
  assert.deepEqual(audit('operation-first', input), { findings: [], unresolved: [] });
  assert.deepEqual(audit('file-first', input).findings, [total('one.ts', 'y', 1)]);
});

test('a partial parse of a sum leaves the result unresolved', () => {
  const files = [{ path: 'helper.ts', text:
    'function stats(a: { x: number, y: number }) { return a.x + extra(a); }\nconst verbs = { stats };' }];
  for (const method of ['file-first', 'operation-first']) {
    const { findings, unresolved } = audit(method, { files });
    assert.deepEqual(findings, []);
    assert.match(unresolved[0], /helper.ts:1/);
  }
  assert.throws(() => audit('unknown', { files }), /Unknown/);
});

test('indented example code in Markdown is never a command or a finding', () => {
  const docs = { path: 'README.md', text:
    '    function count(a: { open: number, closed: number }) { return a.open; }\n    const commands = { count };' };
  const files = [...sample('report-after').files, docs];
  for (const method of ['file-first', 'operation-first']) {
    assert.deepEqual(audit(method, { files }), { findings: [], unresolved: [] });
  }
  assert.match(audit('operation-first', { files: [docs] }).unresolved[0], /registry/);
});
