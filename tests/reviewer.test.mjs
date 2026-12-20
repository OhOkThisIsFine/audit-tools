import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openSession } from '../src/coordinator/session.mjs';
import { createReviewer, formatSource, unselected } from '../src/coordinator/reviewer.mjs';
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
  for (const [kind, items] of p.checklist.groups) assert.ok(view.includes([kind, ...items].join('\n')));
  assert.equal(session.report().coverage.line.checked, 0);
  assert.deepEqual((await openSession(dir)).next(p.requestId), p);
});

test('sections concatenate to the full assignment and record only the displayed spans', async () => {
  const session = await openSession(null, input);
  for (const p of session.claim(2).requests) {
    assert.equal(session.reviewer(p.requestId).read('accounts'), '');
    session.source(p.requestId, [{ path: 'math.ts', start: 3, end: 3 }]);
    session.source(p.requestId, ['other.ts']);
    session.submit({ requestId: p.requestId, text });
  }
  const [p] = session.claim(1).requests;
  const assessor = session.reviewer(p.requestId);
  const brief = assessor.read('brief'), accounts = assessor.read('accounts');
  assert.ok(!brief.includes(text) && accounts.includes('check 0 ' + text));
  assert.ok(!accounts.includes('return n * 2'));
  const at = path => p.files.find(f => f.path === path).index;
  assert.match(assessor.read('source:' + at('math.ts')), /3   return n \* 2/);
  assert.match(assessor.read('source:' + at('other.ts')), /no lines delivered/);
  for (const bad of ['constructor', 'source:-1', 'source:00', 'source:3', 'other']) {
    assert.throws(() => assessor.read(bad), /Expected|outside/);
  }
  const expanded = await assessor.expand(['math.ts', 'app.ts', 'other.ts']);
  assert.doesNotMatch(expanded, /3   return n/);
  assert.match(expanded, /1 \/\/ header/);
  assert.match(expanded, /2 export const result/);
  assert.match(expanded, /1 export const unused/);
  const source = assessor.read('source');
  assert.ok(source.includes('#' + at('other.ts') + ' 1 "other.ts"'));
  assert.doesNotMatch(source, /export const unused|header|footer/);
  const checklist = assessor.read('checklist');
  assert.match(checklist, /expression@1\n\d+ \w+ \d+-\d+/);
  assert.equal(brief + source + accounts + checklist, assessor.read());
  assert.equal(assessor.read(), createReviewer(p).read());
});

test('preview subtracts overlapping facts from disjoint residual lines and preserves empty inventories', () => {
  const assigned = [[2, 5], [9, 10], [12, 15]];
  const facts = [{ lines: [[4, 5], [13, 14]] }, { lines: [[3, 4], [12, 12]] }];
  assert.deepEqual(unselected(assigned, 0, facts), { lines: [[2, 2], [9, 10], [15, 15]], slots: [] });
  assert.equal(unselected([], 0, []), undefined);
});

test('a failed full read remembers no files until the cached source is returned', async () => {
  const packet = { phase: 'assess', requestId: 'id', instructions: 'Compare', focus: 'app.ts',
    files: input.files, assigned: ['math.ts'], excerpts: [], read: [], check: [], checklist: { count: 1, groups: [] } };
  const reviewer = createReviewer(packet, paths => input.files.filter(f => paths.includes(f.path)));
  assert.throws(() => reviewer.read(), /Incomplete checklist/);
  assert.match(await reviewer.expand(['app.ts']), /2 export const result/);
  assert.match(reviewer.read('source'), /3   return n/);
  assert.match(await reviewer.expand(['math.ts']), /already returned/);
});

test('validation previews only omitted ranges, never grants credit or hides a partial assessment', async () => {
  const session = await openSession(null, input);
  for (const p of session.claim(2).requests) {
    await session.reviewer(p.requestId).targets();
    session.submit({ requestId: p.requestId, text });
  }
  const [p] = session.claim(1).requests;
  const reviewer = session.reviewer(p.requestId);
  const { requestId } = p;
  const fact = { read: 0, check: 0, conclusion: 'Calling twice with 4 => output 8.' };
  const draft = { requestId, leads: [], facts: [
    { ...fact, lines: [[2, 2]], slots: [[2, 3]] }, { ...fact, slots: [[1, 2]] },
  ] };
  const expected = { ok: true, requestId, remaining: {
    lines: [[1, 1]], slots: [[0, 0], [4, p.checklist.count - 1]],
    candidates: [{ facts: [0, 1], lines: [[1, 1]], slots: [[0, 0], [4, p.checklist.count - 1]] }],
  } };
  const before = session.report();
  assert.deepEqual(await reviewer.inspect(draft), expected);
  assert.deepEqual(exchange(session, 1, { op: 'validate', value: draft }), expected);
  assert.equal(await reviewer.validate(draft), true);
  await assert.rejects(reviewer.inspect({ ...draft, facts: [{ ...fact, lines: [[1, 3]] }] }), /outside/);
  const full = { ...draft, facts: [{ ...fact, lines: p.lines, slots: [[0, p.checklist.count - 1]] }] };
  assert.deepEqual(await reviewer.inspect(full), { ok: true, requestId });
  assert.deepEqual(session.report(), before);
  session.submit(draft);
  const missing = session.report().missing.filter(u => u.path === p.focus);
  assert.equal(missing.length, p.checklist.count - 3 + 1);
  await assert.rejects(reviewer.inspect(draft), /reservation/);
});

test('a stale preview from a custom validator cannot hide omissions or supply candidates for another selection', async () => {
  const requestId = 'draft';
  const packet = { phase: 'assess', requestId, instructions: 'Compare', focus: 'app.ts', files: input.files,
    read: [], check: [], excerpts: [], lines: [[1, 2]], checklist: { count: 1, groups: [['module', ['0 Module']]] } };
  const stale = { lines: [[1, 1]], slots: [], candidates: [{ facts: [0], lines: [[1, 1]] }] };
  for (const accepted of [true, { ok: true, requestId, remaining: stale }]) {
    const tool = createReviewer(packet, undefined, () => accepted);
    assert.deepEqual(await tool.inspect({ requestId, facts: [], leads: [] }),
      { ok: true, requestId, remaining: { lines: [[1, 2]], slots: [[0, 0]] } });
  }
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
  assert.equal(['brief', 'source', 'accounts', 'checklist'].map(name => run(['--section', name]).stdout).join(''), view);
  assert.match(run(['--section', 'source:0']).stdout, /2 export const result/);
  const empty = ['--section', 'accounts', '--bytes', '32'];
  assert.equal(run(empty).stdout, '');
  assert.equal(run([...empty, '--offset', '0']).stderr, '');
  run([...empty, '--offset', '1'], 2);
  run(['--section', 'accounts', '--bytes', '0'], 2);
  run(['--section', 'source:1'], 2);
  run(['--section', 'brief', '--state', 'state', '--targets'], 2);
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
