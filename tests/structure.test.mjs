import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { ranges } from '../src/coordinator/evidence.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const task = 'Review totals.';
const file = { path: 'total.custom', text: 'CREATE FUNCTION total(int) RETURNS int AS $$\nSELECT $1 + 1 + 2;\n$$ LANGUAGE SQL;' };
const source = { kind: 'source', basis: 'SQL function with one query',
  units: [['function', 1, 3, 'total'], ['expression', 2, 2, 'add one']] };
const passive = { kind: 'passive', basis: 'Title only', units: [] };
const unknown = { kind: 'unknown', basis: 'Unclear dialect', units: [] };
const text = 'Calling `total` => the argument increases by one and then two. [total.custom:1-3]';
const submit = (s, data) => s.submit({ requestId: s.next().requestId, ...data });

function judgment(s, conclusion, omit = []) {
  const { checklist, lines } = s.next();
  const slots = ranges(expandChecklist(checklist).map(([slot]) => slot).filter(slot => !omit.includes(slot)));
  return { facts: [{ read: 0, check: 0, lines, slots, conclusion }], leads: [] };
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
  submit(s, { text: 'Input 0 => `$1 + 1 + 2` yields 3 via 0+1 then 1+2. [total.custom:1-3]',
    structure: { ...source, units: [source.units[1], ['expression', 2, 2, 'add two']] } });
  const assessment = s.next();
  s = await openSession(path);
  assert.deepEqual(s.next(), assessment);
  assert.ok('structures' in assessment && 'checklist' in assessment);
  assert.deepEqual(assessment.structures.read, source);
  const units = expandChecklist(assessment.checklist);
  assert.deepEqual(units.slice(-3).map(([, , label]) => label), ['total 1-3', 'add one 2-2', 'add two 2-2']);
  const [slot, , label] = units.at(-1);
  const omitted = s.report().missing.find(u => u.label === label);
  submit(s, judgment(s, 'One SQL body => the argument is incremented by one and then two.', [slot]));
  assert.equal(s.report().complete, false);
  assert.deepEqual(s.report().missing, [omitted]);
  assert.deepEqual(s.next().excerpts, [{ ...file, start: 1, end: 3 }]);
  for (const body of ['The final `+ 2` => two more than the first sum.', 'For 1 => `$1 + 1 + 2` gives 4.']) {
    submit(s, { text: body + ' [total.custom:2]' });
  }
  submit(s, judgment(s, 'Adding two to the first sum => the input plus three.'));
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
    const conclusion = 'Evaluating the expression => the argument increases by three.';
    assert.throws(() => submit(s, judgment(s, conclusion)), /conflicting/);
    const initial = s.report().missing;
    const pending = initial.filter(u => u.kind === 'structure' || u.kind === 'function').map(u => u.id);
    const assessment = s.next();
    assert.ok('checklist' in assessment);
    const units = expandChecklist(assessment.checklist);
    const omit = units.filter(([, kind]) => kind === 'structure' || kind === 'function').map(([slot]) => slot);
    submit(s, judgment(s, conclusion, omit));
    assert.equal(s.report().complete, false);
    assert.deepEqual(s.next().files, [{ index: 0, path: file.path, lines: 3, spans: [[1, 3, file.text]] }]);
    for (const structure of [source, source]) submit(s, { text, structure });
    assert.equal(s.report().coverage.function.required, 1);
    assert.equal(s.report().coverage.expression.required, 1);
    assert.ok(pending.every(id => s.report().missing.some(u => u.id === id)));
  }
});

test('one reader can supplement even a clean parse without cueing the second reader', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.py', text: 'query = "SELECT 1 + 2"' }] });
  assert.ok(!s.report().coverage.structure);
  const text = 'Binding `query` => the string holds a constant sum. [a.py:1]';
  assert.throws(() => submit(s, { text, extraUnits: [['expression', 1, 2, 'SQL sum']] }), /outside/);
  submit(s, { text, extraUnits: [['expression', 1, 1, 'SQL sum']] });
  assert.ok(!JSON.stringify(s.next()).includes('SQL sum'));
  submit(s, { text: 'Executing the stored `SELECT 1 + 2` => the query would select three. [a.py:1]' });
  const omitted = s.report().missing.find(u => u.label === 'SQL sum 1-1');
  const assessment = s.next();
  assert.ok('checklist' in assessment);
  const [slot] = expandChecklist(assessment.checklist).find(([, , label]) => label === omitted.label);
  submit(s, judgment(s, 'The assignment => the query is stored as a string.', [slot]));
  assert.deepEqual(s.report().missing, [omitted]);
  assert.equal(s.report().complete, false);
});

test('SQL keeps a mandatory independent inventory for operations inside a parsed function', async () => {
  const s = await openSession(null, { task, files: [{ path: 'total.sql.in', text: file.text }] });
  assert.equal(s.report().coverage.function.required, 1);
  assert.equal(s.report().coverage.structure.required, 1);
  assert.deepEqual(s.report().syntax[0].diagnostics, []);
  for (const label of ['Title', 'Heading']) {
    submit(s, { structure: passive, text: label + ' `total` => no executable content. [total.sql.in:1-3]' });
  }
  assert.throws(() => submit(s, judgment(s, 'Passive heading => nothing executable.')), /inventoried function/);
});

test('passive and empty files still need checked module evidence', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a', text: 'Title' }, { path: 'b', text: '' }] });
  for (const body of ['Only `Title` => no operations.', 'The `Title` heading => inert text.']) {
    submit(s, { text: body + ' [a:1]', structure: passive });
  }
  submit(s, judgment(s, 'A single heading => no executable behavior.'));
  assert.deepEqual(s.report().missing.map(u => u.kind), ['module']);
  for (const body of ['Empty file => no definitions.', 'No contents => no effects.']) {
    submit(s, { text: body + ' [b:0]' });
  }
  submit(s, judgment(s, 'No source text => nothing is defined.'));
  assert.equal(s.report().complete, true);
});

test('recovered syntax still needs whole-file evidence and both readings', async () => {
  const s = await openSession(null, { task, files: [{ path: 'a.py', text: 'def total(:\n  return 1' }] });
  const request = s.next();
  assert.ok('diagnosticCount' in request && request.diagnosticCount > 0);
  assert.equal(s.report().coverage.function.required, 1);
  const structure = { kind: 'source', basis: 'One incomplete definition', units: [['function', 1, 2, 'total']] };
  submit(s, { structure, text: 'Missing parenthesis in `total(:` => invalid definition. [a.py:1]' });
  submit(s, { structure, text: 'Invalid `def total(:` signature => loading the function fails. [a.py:1-2]' });
  const reply = judgment(s, 'Incomplete signature => the function cannot load.');
  reply.facts[0].lines = [[1, 1]];
  const assessment = s.next();
  assert.ok('checklist' in assessment);
  const position = expandChecklist(assessment.checklist).findIndex(([, kind]) => kind === 'structure');
  assert.ok(position >= 0);
  reply.facts[0].slots = [[position, position]];
  assert.throws(() => submit(s, reply), /outside common evidence/);
});
