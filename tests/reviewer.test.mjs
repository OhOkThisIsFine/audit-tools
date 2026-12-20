import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openSession } from '../src/coordinator/session.mjs';
import { createReviewer, formatSource } from '../src/coordinator/reviewer.mjs';
import { expandChecklist } from '../src/coordinator/checklist.mjs';
import { deliveries } from '../src/coordinator/lookup.mjs';
import { exchange } from '../src/coordinator/host.mjs';

const input = {
  task: 'Check doubling.',
  files: [
    { path: 'app.ts', text: "import { twice } from './math.js';\r\nexport const result = twice(4);\n" },
    { path: 'math.ts', text: '// header\nexport function twice(n) {\n  return n * 2;\n}\n// footer' },
    { path: 'other.ts', text: 'export const unused = 0;' },
  ],
};
const text = 'Calling `twice` with 4 => `n * 2` gives 8. [app.ts:1-2] [math.ts:3]';

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'private view '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { cwd, dir: join(cwd, 'state') };
}

test('the default map is neutral, candidate reads stay private and draft checking cannot grant credit', async t => {
  const { dir } = workspace(t);
  const session = await openSession(dir, input);
  assert.throws(() => session.reviewer(session.next().requestId), /reserved/);
  const [a, b] = session.claim(2).requests;
  assert.deepEqual(a.anchors, [[0, [['twice', 2, 4]]]]);
  assert.deepEqual(a.anchors, b.anchors);
  assert.ok(!('pairs' in a) && !('pairs' in b));
  const one = session.reviewer(a.requestId), two = session.reviewer(b.requestId);
  const first = one.read();
  assert.match(first, /Use 1 → "math.ts" twice@2-4/);
  assert.match(first, /2 export const result/);
  assert.doesNotMatch(first, /return n|header/);
  const reply = { requestId: a.requestId, text };
  await assert.rejects(one.validate(reply), /delivered|outside/i);
  assert.equal(await one.targets(), '"math.ts"\n2 export function twice(n) {\n3   return n * 2;\n4 }\n');
  assert.deepEqual(deliveries(dir, a.requestId).ranges, [{ path: 'math.ts', start: 2, end: 4 }]);
  assert.deepEqual(deliveries(dir, b.requestId).ranges, []);
  assert.deepEqual(session.next(b.requestId), b);
  await assert.rejects(one.validate({ ...reply, requestId: b.requestId }), /different request/);
  await assert.rejects(two.validate({ requestId: b.requestId, text }), /delivered|outside/i);
  assert.equal(await one.validate(reply), true);
  assert.equal(session.progress().calls, 0);
  session.submit(reply);
  await assert.rejects(one.source(['other.ts']), /manual/);
  assert.deepEqual(session.next(b.requestId), b);
  await two.targets();
  session.submit({ requestId: b.requestId, text });
  const [p] = session.claim(1).requests;
  assert.equal(p.phase, 'assess');
  assert.deepEqual(p.pairs, [[[0], [0]]]);
  assert.ok(!('anchors' in p));
  const assessor = session.reviewer(p.requestId);
  await assert.rejects(assessor.targets(), /Only readers/);
  await assert.rejects(assessor.source(['other.ts']), /exact paths/);
  const view = assessor.read();
  assert.ok(view.includes('read 0 ' + text) && view.includes('check 0 ' + text));
  assert.match(view, /3   return n \* 2/);
  assert.doesNotMatch(view, /header|footer/);
  await assert.rejects(assessor.expand(['other.ts']), /exact paths/);
  const extra = await assessor.expand(['math.ts']);
  assert.match(extra, /1 \/\/ header/);
  assert.match(extra, /5 \/\/ footer/);
  assert.doesNotMatch(extra, /3   return/);
  for (const [slot, , label] of expandChecklist(p.checklist)) assert.ok(view.includes(slot + ' ' + label));
  assert.equal(session.report().coverage.line.checked, 0);
  assert.deepEqual((await openSession(dir)).next(p.requestId), p);
});

test('private expansion fills gaps once and never suppresses an explicit full read', async t => {
  const { dir } = workspace(t);
  const session = await openSession(dir, input);
  const [left, right] = session.claim(2).requests.map(p => session.reviewer(p.requestId));
  await left.targets();
  const extra = await left.expand(['math.ts']);
  assert.equal(extra, '"math.ts" (additional lines)\n1 // header\n5 // footer\n');
  assert.match(await left.expand(['math.ts']), /already returned/);
  const full = await right.expand(['math.ts']);
  assert.equal(full, await left.source(['math.ts']));
  assert.match(full, /3   return/);
  await assert.rejects(left.expand([{ paths: '' }]), /exact paths/);
});

test('expanding a fully displayed path needs no additional lookup or receipt', async () => {
  const session = await openSession(null, input);
  const [p] = session.claim(1).requests;
  const batches = [];
  const reviewer = createReviewer(p, paths => {
    batches.push(paths);
    return session.source(p.requestId, paths);
  });
  reviewer.read();
  const expanded = await reviewer.expand(['app.ts', 'math.ts', 'math.ts']);
  assert.match(expanded, /already returned/);
  assert.match(expanded, /3   return/);
  await reviewer.expand(['math.ts']);
  assert.deepEqual(batches, [['math.ts']]);
  assert.match(await reviewer.source(['app.ts']), /2 export const result/);
  assert.deepEqual(batches, [['math.ts'], ['app.ts']]);
});

test('formatter handles path-only, mixed, raw, compact, empty and partial source results', async () => {
  const group = ['lib/', ['a', 'b']];
  const rows = [{ path: 'a', text: 'A\rB\u2028C\u2029' }, { path: 'b', text: '' }];
  const names = '"lib/a"\n"lib/b"\n', source = '"a"\n1 A\n2 B\n3 C\n"b"\n(empty)\n';
  assert.equal(formatSource(['lib/a', 'lib/b']), names);
  assert.equal(formatSource({ ok: true, files: [group] }), names);
  assert.equal(formatSource({ paths: [group], files: rows }), names + source);
  assert.equal(formatSource(rows), source);
  assert.equal(formatSource([]), '(no matches)\n');
  assert.throws(() => formatSource({ ok: false, error: 'unknown' }), /unknown/);
  assert.throws(() => formatSource([{ path: 'a', start: 7, end: 9, text: 'a' }]), /Incomplete/);
  const p = {
    phase: 'read', requestId: 'id', instructions: 'Inspect', files: [], focus: 'a',
    excerpts: [{ path: 'a', start: 7, end: 7, text: 'resume' }], available: [],
    remaining: { lines: [[7, 7]], checklist: { count: 1, groups: [['function@7', ['0 demo 1-2']]] } },
  };
  const tool = createReviewer(p, async () => rows, async () => ({ ok: false, error: 'bad draft' }));
  assert.match(tool.read(), /7 resume[\s\S]*0 demo 7:1-7:2/);
  assert.equal(await tool.source(['a', 'b']), source);
  await assert.rejects(tool.validate({requestId:'id'}), /bad draft/);
});

test('v11 live reservations and accepted replies still use their original projection', async t => {
  const { dir } = workspace(t);
  await openSession(dir, input);
  const file = join(dir, 'snapshot.json');
  const { frozen } = JSON.parse(readFileSync(file, 'utf8'));
  frozen.version = 11;
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  writeFileSync(file, JSON.stringify({ frozen, hash }));
  const session = await openSession(dir);
  const [a, b] = session.claim(2).requests;
  assert.ok(!('anchors' in a));
  await session.reviewer(a.requestId).source(['math.ts']);
  const response = exchange(session, 2, { op: 'submit', value: { requestId: a.requestId, text } });
  assert.deepEqual(response.progress, session.progress());
  const reopened = await openSession(dir);
  assert.deepEqual(reopened.next(b.requestId), b);
  await reopened.reviewer(b.requestId).source(['math.ts']);
  reopened.submit({ requestId: b.requestId, text });
  const [p] = reopened.claim(2).requests;
  assert.ok(!('pairs' in p));
  assert.deepEqual((await openSession(dir)).next(p.requestId), p);
});

test('coordinate read pages one saved request, looks up source and validates without submission', async t => {
  const { cwd, dir } = workspace(t);
  const session = await openSession(dir, input);
  const [p] = session.claim(1).requests;
  const save = (name, data) => writeFileSync(join(cwd, name), JSON.stringify(data));
  save('packet.json', p);
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  function run(args, status = 0) {
    const r = spawnSync(process.execPath, [cli, 'coordinate', 'read', 'packet.json', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, status, r.stderr);
    if (status) assert.equal(r.stdout, '');
    return r;
  }
  const view = run([]).stdout;
  const first = run(['--bytes', '32']);
  assert.match(first.stderr, /--offset 32/);
  assert.equal(first.stdout + run(['--bytes', String(Buffer.byteLength(view)), '--offset', '32']).stdout, view);
  const bound = ['--state', 'state'];
  assert.match(run([...bound, '--targets']).stdout, /3   return/);
  assert.match(run([...bound, '--paths', 'math']).stdout, /^"math.ts"/);
  save('draft.json', { requestId: p.requestId, text });
  assert.deepEqual(JSON.parse(run([...bound, '--validate', 'draft.json']).stdout), { ok: true, requestId: p.requestId });
  save('packet.json', { ...p, focus: 'other.ts' });
  assert.match(run([...bound, '--validate', 'draft.json'], 2).stderr, /differs/);
  save('packet.json', p);
  save('draft.json', { requestId: 'someone else', text });
  assert.match(run([...bound, '--validate', 'draft.json'], 2).stderr, /different request/);
  run([...bound, '--targets', '--find', 'twice'], 2);
  run(['--targets'], 2);
  const final = await openSession(dir);
  assert.equal(final.progress().calls, 0);
  assert.deepEqual(final.next(p.requestId), p);
  final.submit({ requestId: p.requestId, text });
  const unreserved = final.next();
  save('packet.json', { ...unreserved, anchors: [] });
  assert.match(run([...bound, '--targets'], 2).stderr, /outstanding reservation/);
});
