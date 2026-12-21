import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const state = ['--state', 'private review'];
const slots = ['--jobs', '2'];
const files = [
  { path: 'amount.js', text: 'export const amount = 5;' },
  { path: 'units.js', text: '// distance\nexport const units = "miles";' },
];

function fixture(t, sources = files) {
  const cwd = mkdtempSync(join(tmpdir(), 'manual host '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'input.json'), JSON.stringify({ task: 'Check units.', files: sources }));
  function run(args, input = '', status = 0) {
    const result = spawnSync(process.execPath, [cli, 'coordinate', ...args], { cwd, input, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    if (status) assert.ok(result.stderr.trim());
    return result.stdout;
  }
  function serve(args, messages = []) {
    const input = messages.map(m => typeof m === 'string' ? m : JSON.stringify(m)).join('\r\n');
    const output = run(['serve', ...state, ...args], input);
    const lines = output.trimEnd().split('\n');
    assert.equal(lines.length, messages.length + 1, output);
    return lines.map(line => JSON.parse(line));
  }
  return { cwd, run, serve };
}

function rejected(response, requestId) {
  assert.ok(response.error?.trim());
  assert.deepEqual(response, { ok: false, error: response.error, requestId });
}

test('serve groups private path results without granting access to unseen lines', t => {
  const path = 'supporting/units.js';
  const { serve } = fixture(t, [files[0], { path: 'supporting/a.js', text: '' }, { ...files[1], path }]);
  const [start] = serve(['input.json']);
  const { requestId } = start.requests[0];
  const lookup = queries => ({ op: 'source', requestId, queries });
  const validate = { op: 'validate', value: { requestId, text: 'Reading `units` => miles. [' + path + ':2]' } };
  const [, names, empty, denied, source, accepted] = serve([], [
    lookup([{ paths: '' }]), lookup([{ paths: 'absent' }]), validate, lookup([path]), validate,
  ]);
  assert.deepEqual(names, { ok: true, files: ['amount.js', ['supporting/', ['a.js', 'units.js']]] });
  assert.deepEqual(empty, { ok: true, files: [] });
  rejected(denied, requestId);
  assert.match(denied.error, /outside delivered source/);
  assert.deepEqual(source, { ok: true, files: [{ path, text: files[1].text }] });
  assert.deepEqual(accepted, { ok: true, requestId, remaining: { lines: [[1, 1]] } });
});

test('serve separates grouped names from delivered source in a single private response', t => {
  const path = 'supporting/units.js';
  const { serve } = fixture(t, [files[0], { path: 'supporting/a.js', text: '' }, { ...files[1], path }]);
  const [start] = serve(['input.json', ...slots]);
  const [left, right] = start.requests;
  const lookup = queries => ({ op: 'source', requestId: left.requestId, queries });
  const validate = ({ requestId }) => ({ op: 'validate', value: {
    requestId, text: 'Reading `units` => miles. [' + path + ':2]',
  } });
  const names = { paths: 'supporting/' };
  const line = { path, start: 2, end: 2 };
  const [, invalid, empty, denied, combined, accepted, other] = serve(slots, [
    lookup([names, path, { path, start: 3, end: 3 }]),
    lookup([{ paths: 'absent' }, { find: 'absent' }]), validate(left),
    lookup([line, names]), validate(left), validate(right),
  ]);
  rejected(invalid, left.requestId);
  assert.deepEqual(empty, { ok: true, paths: [], files: [] });
  rejected(denied, left.requestId);
  assert.deepEqual(combined, {
    ok: true, paths: [['supporting/', ['a.js', 'units.js']]],
    files: [{ ...line, text: 'export const units = "miles";' }],
  });
  assert.deepEqual(accepted, { ok: true, requestId: left.requestId, remaining: { lines: [[1, 1]] } });
  rejected(other, right.requestId);
});

test('serve resumes without redispatch, isolates lookups and accepts corrected replies out of order', t => {
  const { serve, run } = fixture(t);
  const [start] = serve(['input.json', ...slots]);
  assert.equal(start.ok, true);
  const [left, right] = start.requests;
  assert.deepEqual(start.requests.map(r => r.phase), ['read', 'check']);
  assert.equal(start.progress.outstanding.length, 2);
  assert.equal(start.progress.calls, 0);
  assert.equal(start.progress.failed, 0);
  assert.equal(start.progress.complete, false);
  const requestId = right.requestId;
  const query = { op: 'source', requestId, queries: [{ path: 'units.js', start: 2, end: 2 }] };
  const text = 'Reading `units` => miles. [units.js:2]';
  const [resume, claim, names, source, invalid, valid, unchanged] = serve(slots, [
    { op: 'claim' }, { ...query, queries: [{ paths: 'units' }] }, query,
    { op: 'submit', value: { requestId, text: 'Reading `units` => miles. [units.js:1]' } },
    { op: 'validate', value: { requestId, text } },
    { op: 'progress' },
  ]);
  assert.deepEqual(resume, { ok: true, requests: [], progress: start.progress });
  assert.deepEqual(claim, resume);
  assert.deepEqual(names, { ok: true, files: ['units.js'] });
  assert.deepEqual(source, { ok: true, files: [{ ...query.queries[0], text: 'export const units = "miles";' }] });
  rejected(invalid, requestId);
  assert.match(invalid.error, /outside delivered source/);
  assert.deepEqual(valid, { ok: true, requestId, remaining: { lines: [[1, 1]] } });
  assert.deepEqual(unchanged, { ok: true, progress: start.progress });

  const [again, accepted, recovered, denied, corrected, stale, status, last] = serve(slots, [
    { op: 'submit', value: { requestId, text } },
    { op: 'next', requestId: left.requestId },
    { op: 'submit', value: { requestId: left.requestId, text } },
    { op: 'submit', value: { requestId: left.requestId, text: 'Reading `amount` => 5. [amount.js:1]' } },
    query, { op: 'progress' }, { op: 'report' },
  ]);
  assert.deepEqual(again, resume);
  assert.deepEqual(accepted.submission, { requestId, outcome: 'accepted', reconciled: false });
  assert.deepEqual(accepted.progress, { calls: 1, active: 2, parked: 0, waiting: 0 });
  assert.equal(accepted.requests.length, 1);
  assert.deepEqual(recovered, { ok: true, request: left });
  rejected(denied, left.requestId);
  assert.match(denied.error, /outside delivered source/);
  assert.deepEqual(corrected.progress, { calls: 2, active: 2, parked: 0, waiting: 0 });
  assert.equal(stale.ok, false);
  assert.deepEqual(last, { ok: true, report: JSON.parse(run(['status', ...state])) });
  assert.deepEqual(status, { ok: true, progress: JSON.parse(run(['progress', ...state])) });
  assert.equal(status.progress.failed, 0);
  assert.equal(status.progress.calls, corrected.progress.calls);
  assert.deepEqual(status.progress.outstanding.map(r => r.requestId).sort(),
    [...accepted.requests, ...corrected.requests].map(r => r.requestId).sort());
  assert.deepEqual(last.report.calls.map(c => c.requestId), [requestId, left.requestId]);
  assert.deepEqual(last.report.calls[0].dispatch.selected, query.queries);
  assert.deepEqual(last.report.coverage, status.progress.coverage);
});

test('serve keeps reading after bad lines and returns the answer only to the waiting reader', t => {
  const { serve } = fixture(t, [files[0]]);
  const [start, malformed, unknown, progress] = serve(['input.json'], ['{', { op: 'unknown' }, { op: 'progress' }]);
  assert.equal(start.requests.length, 1);
  for (const error of [malformed, unknown]) {
    assert.equal(error.ok, false);
    assert.ok(error.error.trim());
  }
  assert.deepEqual(progress, { ok: true, progress: start.progress });
  const { requestId } = start.requests[0];
  const [resume, asked, answered, stale, retry, after] = serve(slots, [
    { op: 'submit', value: { requestId, ask: 'What unit should this use?' } },
    { op: 'answer', value: { requestId, answer: 'Miles' } },
    { op: 'next', requestId }, { op: 'retry' }, { op: 'progress' },
  ]);
  assert.deepEqual(resume.requests.map(r => r.phase), ['check']);
  assert.equal(asked.progress.questionsForUser[0].requestId, requestId);
  assert.deepEqual(answered.progress.questionsForUser, []);
  assert.equal(answered.requests[0].clarifications[0].answer, 'Miles');
  assert.equal(stale.ok, false);
  assert.match(retry.error, /No parked work/);
  assert.deepEqual(after, { ok: true, progress: answered.progress });
  const [checker] = resume.requests;
  const [reopened, recovered] = serve(slots, [{ op: 'next', requestId: checker.requestId }]);
  assert.deepEqual(reopened.requests, []);
  assert.deepEqual(recovered, { ok: true, request: checker });
});

test('serve rejects unrelated flags and surplus arguments before creating the journal', t => {
  const { run, cwd } = fixture(t);
  for (const options of [
    ['--worker', 'unused.mjs'], ['--request', 'other'], ['--jobs', '0'], ['--symbol', 'units'], ['extra.json'],
  ]) {
    assert.equal(run(['serve', 'input.json', ...state, ...options], '', 2), '');
    assert.equal(existsSync(join(cwd, 'private review')), false);
  }
});
