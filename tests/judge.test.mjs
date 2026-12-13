import assert from 'node:assert/strict';
import test from 'node:test';
import { blind, grade } from '../src/judge.mjs';

const code = { path: 'sum.js', text: 'function total(x) {\n  return x.open;\n}' };
const bug = { id: 'secret-case', split: 'secret-split', digest: 'abc', task: 'Check totals', files: [code] };
const control = { ...bug, id: 'secret-control', digest: 'def', files: [{ ...code, text: 'return x.all;' }] };
const line = { path: code.path, line: 2 };
const omission = { claim: 'Closed missing', evidence: [line] };
const alternate = { claim: 'Total excludes closed items', evidence: [{ ...line, line: 1 }] };
const attempt = { method: 'secret-method', caseId: bug.id, repeat: 1, status: 'complete',
  findings: [omission], unresolved: [] };
const target = { id: 'closed', description: 'Closed missing' };
const answers = [{ caseId: bug.id, digest: bug.digest, targets: [target] }];
const empty = { found: [], missed: [], pending: [], falsePositives: [], additional: [] };

test('blind packets project public fields and collapse identical claims independent of attempt order', () => {
  const first = { ...omission, evidence: [line, { path: code.path, line: 1 }, line], notes: 'secret' };
  const same = { evidence: [{ line: 1, path: code.path }, { ...line, method: 'secret' }], claim: first.claim };
  const cases = [control, { ...bug, files: [{ ...code, commit: 'secret' }] }];
  const attempts = [
    { ...attempt, usage: 'secret', findings: [first, alternate] },
    { ...attempt, method: 'secret-other', findings: [same] },
    { ...attempt, caseId: control.id, findings: [same] },
  ];
  const packet = blind({ cases, attempts });
  assert.deepEqual(packet, blind({ cases: [...cases].reverse(), attempts: [...attempts].reverse() }));
  assert.doesNotMatch(JSON.stringify(packet), /secret|complete|repeat/);
  const [a, b] = packet.cases;
  assert.equal(a.id, bug.digest);
  assert.deepEqual(a.files, [code]);
  assert.equal(a.findings.length, 2);
  const cited = a.findings.find(f => f.claim === first.claim);
  assert.deepEqual(cited.evidence, [{ path: code.path, line: 1 }, line]);
  assert.notEqual(cited.id, b.findings[0].id);
});

test('different claims can earn the same independent credit once, without automatic label matching', () => {
  const run = { cases: [bug], attempts: [
    attempt, { ...attempt, findings: [alternate] }, { ...attempt, findings: [alternate, omission, omission] },
  ] };
  const decisions = blind(run).cases[0].findings.map(({ id }) => ({ id, target: target.id }));
  const unjudged = grade(run, answers);
  assert.deepEqual(unjudged[0].missed, [target.id]);
  assert.equal(unjudged[2].pending.length, 2);
  assert.deepEqual(grade(run, answers, decisions), run.attempts.map(() => ({ ...empty, found: [target.id] })));
});

test('failed, empty and unresolved attempts keep all misses even when other attempts succeed', () => {
  const run = { cases: [bug], attempts: [
    { ...attempt, status: 'failed' }, { ...attempt, findings: [] },
    { ...attempt, findings: [], unresolved: ['Unknown'] }, attempt,
  ] };
  const { id } = blind(run).cases[0].findings[0];
  const miss = { ...empty, missed: [target.id] };
  assert.deepEqual(grade(run, answers, [{ id, target: target.id }]), [
    miss, miss, miss, { ...empty, found: [target.id] },
  ]);
});

test('a clean control separates pending claims, false positives and new confirmed defects', () => {
  const findings = ['unknown', 'invalid', 'extra', 'same extra'].map(claim => ({ ...omission, claim }));
  const run = { cases: [control], attempts: [{ ...attempt, caseId: control.id, findings }] };
  const claims = blind(run).cases[0].findings;
  const id = claim => claims.find(f => f.claim === claim).id;
  const decisions = [
    { id: id('unknown'), verdict: 'pending' }, { id: id('invalid'), verdict: 'false-positive' },
    { id: id('extra'), additional: 'new' }, { id: id('same extra'), additional: 'new' },
  ];
  assert.deepEqual(grade(run, [{ caseId: control.id, digest: control.digest, targets: [] }], decisions), [
    { ...empty, pending: [id('unknown')], falsePositives: [id('invalid')], additional: ['new'] },
  ]);
});

test('stale keys, duplicate or malformed targets and unbound or ambiguous decisions are rejected', () => {
  const run = { cases: [bug], attempts: [attempt] };
  const row = answers[0];
  for (const key of [null, [], [null], [{ ...row, caseId: 'wrong' }], [{ ...row, digest: 'stale' }],
    [{ ...row, targets: [target, target] }], [{ ...row, targets: [{ ...target, description: ' ' }] }],
    [{ ...row, targets: [{ ...target, method: 'leak' }] }]]) {
    assert.throws(() => grade(run, key));
  }
  const both = { ...run, cases: [bug, control] };
  assert.throws(() => grade(both, [row, row]), /Duplicate case/);
  const { id } = blind(run).cases[0].findings[0];
  const valid = { id, target: target.id };
  for (const decisions of [null, [null], [{}], [valid, valid], [{ ...valid, id: 'stale' }],
    [{ ...valid, verdict: 'pending' }], [{ id, verdict: 'invalid' }], [{ id, target: 'unknown' }],
    [{ id, additional: target.id }], [{ id, additional: '' }]]) {
    assert.throws(() => grade(run, answers, decisions));
  }
  const changed = { ...run, attempts: [{ ...attempt, findings: [alternate] }] };
  assert.throws(() => grade(changed, answers, [valid]), /stale finding/);
  const withControl = { cases: both.cases, attempts: [{ ...attempt, caseId: control.id }] };
  const wrongId = blind(withControl).cases.find(c => c.id === control.digest).findings[0].id;
  assert.throws(() => grade(withControl, [...answers, { caseId: control.id, digest: control.digest, targets: [] }],
    [{ id: wrongId, target: target.id }]), /Unknown target/);
});
