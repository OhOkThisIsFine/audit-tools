import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
    facts: [{ read: 0, check: 0, lines: [[1, 1]], slots: [[0, assessment.units.length - 1]],
      conclusion: 'Two integer arguments => their sum, 5 for 2 and 3.' }],
  }));
  const report = coordinate(dir, ['submit', 'reply.json', ...state]);
  assert.equal(report.complete, true);
  assert.deepEqual(report.coverage.function, { required: 1, checked: 1 });
});
