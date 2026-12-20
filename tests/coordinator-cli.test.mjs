import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

function coordinate(cwd, args, status = 0) {
  const result = spawnSync(process.execPath, [cli, 'coordinate', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  if (status === 0) return JSON.parse(result.stdout);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.trim());
  return result.stderr;
}

test('manual review resumes the same request and keeps the independent check blind', t => {
  const dir = mkdtempSync(join(tmpdir(), 'manual review '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = ['--state', 'private review'];
  writeFileSync(join(dir, 'input.json'), JSON.stringify({
    task: 'Check the total.',
    settings: { model: 'manual', tools: 'none', policy: 'offline' },
    files: [{ path: 'total.js', text: 'export function total(a, b) { return a + b; }' }],
  }));
  const first = coordinate(dir, ['start', 'input.json', ...state]);
  assert.equal(first.phase, 'read');
  assert.deepEqual(first.catalog, { count: 1, directories: [['', 1]] });
  assert.deepEqual(first.files[0].spans, [[1, 1, 'export function total(a, b) { return a + b; }']]);
  assert.ok(first.requestId);
  coordinate(dir, ['start', 'input.json', ...state], 2);
  assert.match(coordinate(dir, ['retry', ...state], 2), /No parked work/);
  assert.equal(coordinate(dir, ['status', ...state]).complete, false);
  assert.deepEqual(coordinate(dir, ['next', ...state]), first);

  const text = 'For two and three => `a + b` returns five. [total.js:1]';
  writeFileSync(join(dir, 'reply.json'), JSON.stringify({ requestId: first.requestId, text }));
  const second = coordinate(dir, ['submit', 'reply.json', ...state]);
  assert.equal(second.phase, 'check');
  assert.notEqual(second.requestId, first.requestId);
  assert.ok(!JSON.stringify(second).includes(text));
  coordinate(dir, ['submit', 'reply.json', ...state], 2);
  assert.deepEqual(coordinate(dir, ['next', ...state]), second);

  writeFileSync(join(dir, 'reply.json'), JSON.stringify({
    requestId: second.requestId, text: 'With 2 and 3 => `total` returns 5. [total.js:1]',
  }));
  const assessment = coordinate(dir, ['submit', 'reply.json', ...state]);
  assert.equal(assessment.phase, 'assess');
  writeFileSync(join(dir, 'reply.json'), JSON.stringify({
    requestId: assessment.requestId, leads: [],
    facts: [{ read: 0, check: 0, lines: [[1, 1]], slots: [[0, assessment.checklist.count - 1]],
      conclusion: 'Two integer arguments => their sum, 5 for 2 and 3.' }],
  }));
  const report = coordinate(dir, ['submit', 'reply.json', ...state]);
  assert.equal(report.complete, true);
  assert.deepEqual(report.coverage.function, { required: 1, checked: 1 });
});

test('manual batches reserve once, accept out of order and allow private source without another review', t => {
  const dir = mkdtempSync(join(tmpdir(), 'parallel manual '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = ['--state', 'journal'];
  const slots = [...state, '--jobs', '2'];
  const files = [{ path: 'amount.py', text: 'total = 5' }, { path: 'other.rule', text: 'five' }];
  writeFileSync(join(dir, 'input.json'), JSON.stringify({ task: 'Check totals.', files }));
  coordinate(dir, ['start', 'input.json', ...state, '--jobs', '0'], 2);
  const batch = coordinate(dir, ['start', 'input.json', ...slots]);
  const [left, right] = batch.requests;
  assert.equal(right.focus, files[0].path);
  assert.deepEqual(left.catalog, { count: 2, directories: [['', 2]] });
  assert.deepEqual(coordinate(dir, ['source', ...state, '--request', left.requestId, '--paths', 'other']),
    ['other.rule']);
  assert.deepEqual(right.files[0].spans, [[1, 1, files[0].text]]);
  assert.deepEqual(batch.outstanding.map(p => p.phase), ['read', 'check']);
  assert.deepEqual(coordinate(dir, ['next', ...slots]).requests, []);
  assert.deepEqual(coordinate(dir, ['source', ...state, '--request', right.requestId, 'other.rule']), [files[1]]);
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ requestId: right.requestId,
    text: 'Reading `total` => `five`. [amount.py:1] [other.rule:1]' }));
  const refill = coordinate(dir, ['submit', 'result.json', ...slots]);
  assert.equal(refill.requests.length, 1);
  assert.equal(refill.requests[0].focus, 'other.rule');
  assert.deepEqual(refill.requests[0].files[0].spans, [[1, 1, files[1].text]]);
  assert.deepEqual(coordinate(dir, ['next', ...state, '--request', left.requestId]), left);
  coordinate(dir, ['source', ...state, '--request', right.requestId, 'amount.py'], 2);
  const status = coordinate(dir, ['status', ...state]);
  assert.equal(status.calls.length, 1);
  assert.deepEqual(status.calls[0].paths, ['amount.py', 'other.rule']);
});

test('submit and answer record progress while an outstanding manual reader prevents automatic review', t => {
  const dir = mkdtempSync(join(tmpdir(), 'manual handoff '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = ['--state', 'journal'];
  const automatic = [...state, '--worker', 'unused.mjs'];
  const save = data => writeFileSync(join(dir, 'message.json'), JSON.stringify(data));
  save({ task: 'Check units.', files: [{ path: 'distance.js', text: 'const distance = 5' }] });
  const { requests, outstanding } = coordinate(dir, ['start', 'message.json', ...state, '--jobs', '2']);
  const { requestId } = requests[0];
  save({ requestId, ask: 'Which unit?' });
  const asked = coordinate(dir, ['submit', 'message.json', ...automatic]);
  assert.equal(asked.calls.length, 1);
  assert.deepEqual(asked.outstanding, [outstanding[1]]);
  save({ requestId, answer: 'Miles' });
  const answered = coordinate(dir, ['answer', 'message.json', ...automatic]);
  assert.equal(answered.clarifications[0].answer, 'Miles');
  assert.deepEqual(answered.outstanding, asked.outstanding);
  assert.match(coordinate(dir, ['next', ...automatic], 2), /Reconcile/);
});

test('reconciling interrupted parallel workers never reserves another copy or switches to manual work', t => {
  const dir = mkdtempSync(join(tmpdir(), 'parallel recovery '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const module = new URL('../src/coordinator/session.mjs', import.meta.url);
  const state = ['--state', 'interrupted'];
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { openSession } from '${module.href}';
    const s = await openSession('interrupted', {
      task: 'Check the binding.', files: [{path:'a.py', text:'n = 1'}, {path:'b.py', text:'same = 1'}]
    });
    await s.run((p, lookup) => {
      lookup(['b.py']);
      if (p.phase === 'check') process.exit(0);
      return new Promise(() => {});
    }, 2);
  `], { cwd: dir, windowsHide: true });
  const { outstanding } = coordinate(dir, ['status', ...state]);
  assert.equal(outstanding.length, 2);
  coordinate(dir, ['next', ...state, '--jobs', '3'], 2);
  for (const [i, { requestId }] of outstanding.entries()) {
    const packet = coordinate(dir, ['next', ...state, '--request', requestId]);
    assert.equal(packet.focus, 'a.py');
    const reply = i ? { requestId, text: 'Reading `n` => 1, matching `same`. [a.py:1] [b.py:1]' }
      : { requestId, ask: 'Which unit?' };
    writeFileSync(join(dir, 'recovered.json'), JSON.stringify(reply));
    const result = coordinate(dir, ['submit', 'recovered.json', ...state, ...(i ? [] : ['--worker', 'unused.mjs'])]);
    assert.equal(result.outstanding.length, 1 - i);
    assert.equal(result.dispatchUncertain, !i);
    assert.equal(result.calls[i].dispatch.reconciled, true);
    if (!i) {
      writeFileSync(join(dir, 'answer.json'), JSON.stringify({ requestId, answer: 'Miles' }));
      const answered = coordinate(dir, ['answer', 'answer.json', ...state, '--jobs', '3']);
      assert.equal(answered.clarifications[0].answer, 'Miles');
      assert.deepEqual(answered.outstanding, result.outstanding);
    }
  }
  assert.equal(coordinate(dir, ['next', ...state, '--jobs', '3']).requests.length, 3);
});

test('preview asks about candidate scope before dispatch and answer resumes the waiting reader', t => {
  const dir = mkdtempSync(join(tmpdir(), 'operator questions '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [{ path: 'archive/old', text: 'old' }, { path: 'now', text: 'current' }];
  const save = data => writeFileSync(join(dir, 'message.json'), JSON.stringify(data));
  save({ task: 'Check the units.', files });
  const preview = coordinate(dir, ['preview', 'message.json']);
  assert.match(preview.scopeQuestion, /1 potentially retired/);
  assert.equal(preview.scopePlan.skipped.length, 0);
  const state = ['--state', 'journal', '--jobs', '2'];
  save({ task: 'Check the units.', files, settings: { retiredPaths: ['archive'], activeOnly: true } });
  const { requests } = coordinate(dir, ['start', 'message.json', ...state]);
  const { requestId } = requests[0];
  save({ requestId, ask: 'What unit should this use?' });
  const result = coordinate(dir, ['submit', 'message.json', ...state]);
  assert.equal(result.questionsForUser[0].requestId, requestId);
  assert.equal(result.requests.length, 0);
  save({ requestId, answer: 'Miles' });
  const resumed = coordinate(dir, ['answer', 'message.json', ...state]);
  assert.equal(resumed.requests[0].clarifications[0].answer, 'Miles');
  assert.equal(resumed.questionsForUser.length, 0);
});
