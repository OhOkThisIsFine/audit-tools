import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const task = 'Review totals.';
const file = { path: 'total.custom', text: 'CREATE FUNCTION total(int) RETURNS int AS $$\nSELECT $1 + 1 + 2;\n$$ LANGUAGE SQL;' };
const source = { kind: 'source', basis: 'SQL function with one query',
  units: [['function', 1, 3, 'total'], ['expression', 2, 2, 'add one']] };
const passive = { kind: 'passive', basis: 'Title only', units: [] };
const unknown = { kind: 'unknown', basis: 'Unclear dialect', units: [] };
const text = 'The only function adds 1 then 2 to its argument. [total.custom:1-3]';
const submit = (s, data) => s.submit({ requestId: s.next().requestId, ...data });

function judgment(s, conclusion) {
  const { units, lines } = s.next();
  return { facts: [{ read: 0, check: 0, lines, ids: units.map(([id]) => id), conclusion }], leads: [] };
}

test('two private inventories combine without losing one-sided bodies or same-line terms on replay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'syntax '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'review');
  let s = await openSession(path, { task, files: [file] });
  assert.equal(s.report().coverage.structure.required, 1);
  assert.match(s.next().instructions, /Audit only/);
  submit(s, { text, structure: source });
  const second = s.next();
  assert.ok('structureRequired' in second && second.structureRequired);
  assert.ok(!('structures' in second) && !('remaining' in second));
  assert.ok(!JSON.stringify(second).includes('add one'));
  assert.ok(!s.report().coverage.function);
  submit(s, { text: 'Input 0 yields 3 via 0+1 then 1+2. [total.custom:1-3]',
    structure: { ...source, units: [source.units[1], ['expression', 2, 2, 'add two']] } });
  const assessment = s.next();
  s = await openSession(path);
  assert.deepEqual(s.next(), assessment);
  assert.ok('structures' in assessment && 'units' in assessment);
  assert.deepEqual(assessment.structures.read, source);
  assert.deepEqual(assessment.units.slice(-3).map(([, , label]) => label), ['total 1-3', 'add one 2-2', 'add two 2-2']);
  const reply = judgment(s, 'One SQL body returns the argument incremented by one and then two.');
  const omitted = reply.facts[0].ids.pop();
  submit(s, reply);
  assert.equal(s.report().complete, false);
  assert.deepEqual(s.report().missing.map(u => u.id), [omitted]);
  assert.deepEqual(s.next().excerpts, [{ path: file.path, text: 'SELECT $1 + 1 + 2;\n', start: 2, end: 2 }]);
  for (const body of ['Adds two to the first sum.', 'For 1 the final addition gives 4.']) {
    submit(s, { text: body + ' [total.custom:2]' });
  }
  submit(s, judgment(s, 'The last addition supplies the remaining two.'));
  assert.equal(s.report().complete, true);
  assert.deepEqual((await openSession(path)).report(), s.report());
});

test('missing, contradictory and malformed reader records cannot advance an assignment', async () => {
  const s = await openSession(null, { task, files: [file] });
  const request = s.next();
  for (const structure of [undefined, {}, { ...source, units: [] }, { ...source, basis: ' ' },
    { ...passive, units: source.units }, { ...source, units: [source.units[0], source.units[0]] },
    { ...source, units: [['function', 0, 3, 'total']] }, { ...source, units: [['function', 1, 4, 'total']] }]) {
    assert.throws(() => submit(s, { text, structure }));
    assert.deepEqual(s.next(), request);
  }
});

test('disagreement or uncertainty keeps the file open and rediscovery preserves candidate IDs', async () => {
  for (const pair of [[source, passive], [unknown, unknown]]) {
    const s = await openSession(null, { task, files: [file] });
    for (const structure of pair) submit(s, { text, structure });
    const reply = judgment(s, 'Initial reading.');
    assert.throws(() => submit(s, reply), /conflicting/);
    const initial = s.report().missing;
    const pending = initial.filter(u => u.kind === 'structure' || u.kind === 'function').map(u => u.id);
    reply.facts[0].ids = reply.facts[0].ids.filter(id => !pending.includes(id));
    submit(s, reply);
    assert.equal(s.report().complete, false);
    assert.deepEqual(s.next().files, [file]);
    for (const structure of [source, source]) submit(s, { text, structure });
    assert.equal(s.report().coverage.function.required, 1);
    assert.equal(s.report().coverage.expression.required, 1);
    assert.ok(pending.every(id => s.report().missing.some(u => u.id === id)));
  }
});

test('one reader can supplement even a clean parse without cueing the second reader', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.py', text: 'query = "SELECT 1 + 2"' }] });
  assert.ok(!s.report().coverage.structure);
  const text = 'The query text contains a constant sum. [a.py:1]';
  assert.throws(() => submit(s, { text, extraUnits: [['expression', 1, 2, 'SQL sum']] }), /outside/);
  submit(s, { text, extraUnits: [['expression', 1, 1, 'SQL sum']] });
  assert.ok(!JSON.stringify(s.next()).includes('SQL sum'));
  submit(s, { text: 'If executed the string would select three. [a.py:1]' });
  const id = s.report().missing.find(u => u.label === 'SQL sum 1-1').id;
  const reply = judgment(s, 'The assignment stores a query string.');
  reply.facts[0].ids = reply.facts[0].ids.filter(value => value !== id);
  submit(s, reply);
  assert.deepEqual(s.report().missing.map(u => u.id), [id]);
  assert.equal(s.report().complete, false);
});

test('SQL keeps a mandatory independent inventory for operations inside a parsed function', async () => {
  const s = await openSession(null, { task, files: [{ path: 'total.sql.in', text: file.text }] });
  assert.equal(s.report().coverage.function.required, 1);
  assert.equal(s.report().coverage.structure.required, 1);
  assert.deepEqual(s.report().syntax[0].diagnostics, []);
  for (const label of ['Title', 'Heading']) submit(s, { structure: passive, text: label + ' [total.sql.in:1-3]' });
  assert.throws(() => submit(s, judgment(s, 'Nothing executable.')), /inventoried function/);
});

test('passive and empty files still need checked module evidence', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a', text: 'Title' }, { path: 'b', text: '' }] });
  for (const body of ['Title only', 'One heading']) submit(s, { text: body + ' [a:1]', structure: passive });
  submit(s, judgment(s, 'The sole heading contributes no behavior.'));
  assert.deepEqual(s.report().missing.map(u => u.kind), ['module']);
  for (const body of ['Empty file', 'No contents']) submit(s, { text: body + ' [b:0]' });
  submit(s, judgment(s, 'The empty file defines nothing.'));
  assert.equal(s.report().complete, true);
});

test('recovered syntax still needs whole-file evidence and both readings', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.py', text: 'def total(:\n  return 1' }] });
  const request = s.next();
  assert.ok('diagnosticCount' in request && request.diagnosticCount > 0);
  assert.equal(s.report().coverage.function.required, 1);
  const structure = { kind: 'source', basis: 'One incomplete definition', units: [['function', 1, 2, 'total']] };
  submit(s, { structure, text: 'The definition lacks a closing parenthesis. [a.py:1]' });
  submit(s, { structure, text: 'The signature prevents loading the function. [a.py:1-2]' });
  const reply = judgment(s, 'The function cannot load.');
  reply.facts[0].lines = [[1, 1]];
  reply.facts[0].ids = [s.report().missing.find(u => u.kind === 'structure').id];
  assert.throws(() => submit(s, reply), /outside common evidence/);
});
