import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewerView, viewPage } from '../src/coordinator/view.mjs';

const packet = {
  requestId: 'example', task: 'Inspect the result', phase: 'read', instructions: 'Read all assigned lines.',
  focus: 'a', files: [], excerpts: [{ path: 'a', start: 3, end: 3, text: '🧭\n' }],
  available: ['a', 'lib/x', 'lib/y', 'nested/lib/y', 'name with spaces', 'lib/[z]'],
  settings: { policy: 'static' }, remaining: { lines: [[3, 3]], units: [[0, 'function', 'f']] },
  clarifications: [{ question: 'Include zero?', answer: 'Yes' }],
};

test('residual views preserve all instructions, excerpts, slots, names and private context', () => {
  const { available, ...expected } = packet;
  const { directories, guide, ...actual } = reviewerView(packet);
  assert.deepEqual(actual, expected);
  assert.deepEqual(directories.flatMap(([prefix, names]) => names.map(n => prefix + n)), available);
  const saved = JSON.parse(JSON.stringify(reviewerView(packet)));
  assert.deepEqual(reviewerView(saved), saved);
  const legacy = { requestId: saved.requestId, phase: saved.phase, ...saved };
  assert.equal(JSON.stringify(reviewerView(legacy)), JSON.stringify(legacy));
  assert.ok(guide);
  for (const invalid of [{ requests: [packet] }, { ...packet, phase: 'assess' },
    { ...packet, read: ['surprise'] }, { ...packet, check: [] }, { ...reviewerView(packet), read: [] }]) {
    assert.throws(() => reviewerView(invalid), /original review packet/);
  }
});

test('saved views can page and select visible lines but cannot pretend to expand missing evidence', () => {
  const { available, ...assignment } = packet;
  const original = { ...assignment, phase: 'assess', read: ['[b:2-3]'], check: ['[b:3]'],
    files: [{ path: 'b', text: 'before\r\nshown\nmore\nafter' }] };
  const saved = JSON.parse(JSON.stringify(reviewerView(original)));
  assert.deepEqual(reviewerView(saved), saved);
  assert.deepEqual(reviewerView(saved, ['0:3']).files[0].spans, [[3, 3, 'more\n']]);
  for (const request of [['0'], ['0:1-3'], ['0:3', '0:4']]) {
    assert.throws(() => reviewerView(saved, request), /private source lookup/);
  }
  saved.files[0].spans[0][2] = 'shown\n';
  assert.throws(() => reviewerView(saved, ['0:3']), /Incomplete source span/);
});

test('bounded pages preserve UTF-8 characters and resume exactly, even inside one long line', () => {
  const view = reviewerView(packet);
  const text = JSON.stringify(view) + '\n';
  const raw = Buffer.from(text);
  const compass = raw.indexOf('🧭');
  const size = String(Buffer.byteLength('🧭'));
  const first = viewPage(view, String(compass + 1));
  assert.equal(first.next, compass);
  const pages = [first.data.toString()];
  let offset = first.next;
  while (offset !== null) {
    const page = viewPage(view, size, String(offset));
    assert.ok(page.data.length <= Number(size));
    pages.push(page.data.toString());
    offset = page.next;
  }
  assert.equal(pages.join(''), text);
  for (const [bytes, start] of [['0', '0'], ['1', String(compass)], [size, String(compass + 1)],
    ['1.2', '0'], [size, '-1'], [size, String(raw.length)], ['9007199254740992', '0']]) {
    assert.throws(() => viewPage(view, bytes, start));
  }
});

test('view CLI uses a single packet without state, supports expansion and keeps continuation off stdout', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'view packet '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'coordinate', ...args], { cwd, encoding: 'utf8' });
  const file = 'private packet.json';
  const original = { ...packet, phase: 'check', excerpts: [], available: [],
    files: [{ path: 'a', text: 'α\r\n🧭' }] };
  writeFileSync(join(cwd, file), JSON.stringify(original));
  const full = run('view', file);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), reviewerView(original));
  const first = run('view', file, '--bytes', String(Buffer.byteLength(full.stdout) - 1));
  const next = first.stderr.match(/^Continue with --offset (\d+)\s*$/);
  assert.ok(next);
  const last = run('view', file, '--bytes', '1', '--offset', next[1]);
  assert.equal(last.stderr, '');
  assert.equal(first.stdout + last.stdout, full.stdout);
  const expanded = run('view', file, '0:2');
  assert.deepEqual(JSON.parse(expanded.stdout).files[0].spans, [[2, 2, '🧭']]);
  for (const args of [['view', file, '--state', 'elsewhere'], ['view', file, '--offset', '0'],
    ['view', file, '0', '2'], ['status', '--state', 'elsewhere', '--bytes', '1']]) {
    const bad = run(...args);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
  }
  assert.deepEqual(readdirSync(cwd), [file]);
});
