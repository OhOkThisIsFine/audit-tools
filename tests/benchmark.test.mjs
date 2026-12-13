import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runBenchmark, validateRun } from '../src/benchmark.mjs';
import { blind } from '../src/judge.mjs';
import { report } from '../src/report.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const settings = { model: 'test', tools: 'none', policy: 'same' };
const cases = [{
  id: 'broken', split: 'held-out', task: 'Check the arithmetic.',
  files: [{ path: 'sum.py', text: 'return 2 + 2' }],
}];

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'method comparison '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function adapter(dir, id, body) {
  const path = id + '.mjs';
  writeFileSync(join(dir, path), body);
  return { id, version: '1', adapter: path };
}

function bench(cwd, args, status = 0) {
  const result = spawnSync(process.execPath, [cli, 'bench', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
}

test('two independent adapters get identical inputs, alternate order and replay without source or adapters', t => {
  const dir = workspace(t);
  const body = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const packet = JSON.parse(readFileSync(0, 'utf8'));
    assert.deepEqual(packet, ${JSON.stringify({ task: cases[0].task, files: cases[0].files, settings })});
    writeFileSync('marker', 'one invocation only', {flag:'wx'});
    const usage = {inputTokens:9,cachedInputTokens:4,outputTokens:3,toolCalls:1,retries:2,costUSD:0.5};
  `;
  const files = adapter(dir, 'files', body + `
    const claim = {claim:'Arithmetic is wrong',evidence:[{path:'sum.py',line:1}]};
    console.log(JSON.stringify({findings:[claim,claim],unresolved:[],usage}));`);
  const other = adapter(dir, 'other', body + `
    console.log(JSON.stringify({findings:[],unresolved:['No applicable rule'],usage}));`);
  const suite = { settings, cases, repeats: 2, methods: [files, other] };
  writeFileSync(join(dir, 'suite.json'), JSON.stringify(suite));
  const key = bench(dir, ['key', 'suite.json']);
  key[0].targets.push({ id: 'arithmetic', description: 'Wrong calculation' });
  bench(dir, ['run', 'suite.json', '--out', 'run.json']);
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.deepEqual(run.attempts.map(a => a.method), ['files', 'other', 'other', 'files']);
  for (const file of ['suite.json', files.adapter, other.adapter]) rmSync(join(dir, file));
  const packet = bench(dir, ['blind', 'run.json']);
  assert.equal(packet.cases[0].findings.length, 1);
  const decision = { id: packet.cases[0].findings[0].id, target: 'arithmetic' };
  writeFileSync(join(dir, 'key.json'), JSON.stringify(key));
  writeFileSync(join(dir, 'judgments.json'), JSON.stringify([decision]));
  const args = ['score', 'run.json', '--key', 'key.json'];
  const pending = bench(dir, args, 1);
  assert.equal(pending.summary[0].pending, 2);
  assert.equal(pending.summary[0].found, 0);
  const scored = bench(dir, [...args, '--decisions', 'judgments.json']);
  assert.equal(scored.incomplete, false);
  for (const pair of scored.pairs) {
    assert.deepEqual(pair.targets, [{ id: 'arithmetic', foundBy: ['files'], missedBy: ['other'] }]);
  }
  const [winner, miss] = scored.summary;
  assert.equal(winner.knownRecall, 1);
  assert.equal(winner.found, 2);
  assert.equal(winner.tokens, 24);
  assert.equal(winner.usage.cachedInputTokens, 8);
  assert.equal(winner.usage.retries, 4);
  assert.equal(winner.costUSDPerConfirmed, 0.5);
  assert.equal(winner.byRepeat.length, 2);
  assert.equal(miss.missed, 2);
  assert.equal(miss.knownRecall, 0);
  assert.equal(miss.unresolved, 2);
  assert.equal(miss.tokensPerConfirmed, null);
  bench(dir, [...args, '--out', 'run.json'], 2);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')), run);
  run.attempts.pop();
  assert.throws(() => validateRun(run), /checksum/);
});

test('invalid responses, invalid citations and failed calls stay in the denominator with known spend', async t => {
  const dir = workspace(t);
  const methods = [
    adapter(dir, 'unreadable', 'console.log("bad json")'),
    adapter(dir, 'crashed', 'process.exit(1)'),
    adapter(dir, 'failed', 'console.log(JSON.stringify({error:"offline",usage:{costUSD:1}}))'),
    adapter(dir, 'badmeter', 'console.log(JSON.stringify({usage:{inputTokens:2,cachedInputTokens:3}}))'),
    adapter(dir, 'invalid', `console.log(JSON.stringify({
      findings:[{claim:"impossible",evidence:[{path:"sum.py",line:40}]}],unresolved:[],usage:{costUSD:2}}))`),
  ];
  const run = await runBenchmark({ settings, cases, methods, repeats: 1 }, dir);
  const key = [{ caseId: 'broken', digest: run.cases[0].digest, targets: [{ id: 'a', description: 'target' }] }];
  const result = report(run, key);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.summary.map(r => r.usage.costUSD), [null, null, 1, null, 2]);
  assert.ok(result.summary.every(r => r.failed === 1 && r.missed === 1 && r.tokens === null));
  assert.equal(blind(run).cases[0].findings.length, 0);
  assert.match(run.attempts[4].error, /Evidence/);
});

test('an unusable output path stops execution before an adapter can spend anything', t => {
  const dir = workspace(t);
  const marker = join(dir, 'started');
  const body = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`;
  const methods = ['first', 'second'].map(id => adapter(dir, id, body));
  writeFileSync(join(dir, 'suite.json'), JSON.stringify({ cases, methods, settings, repeats: 1 }));
  bench(dir, ['run', 'suite.json', '--out', 'suite.json'], 2);
  bench(dir, ['run', 'suite.json', '--out', 'missing/file.json'], 2);
  assert.equal(existsSync(marker), false);
  bench(dir, ['run', 'missing.json', '--out', 'empty.json'], 2);
  assert.equal(existsSync(join(dir, 'empty.json')), false);
});

test('nonzero exits retain billed failures and blank error messages still replay', async t => {
  const dir = workspace(t);
  const methods = [
    adapter(dir, 'paid', 'console.log(JSON.stringify({usage:{costUSD:2},error:"offline"}));process.exitCode=1;'),
    adapter(dir, 'blank', 'console.log(JSON.stringify({error:"  "}));'),
  ];
  const run = await runBenchmark({ methods, settings, cases, repeats: 1 }, dir);
  assert.equal(run.attempts[0].usage?.costUSD, 2);
  assert.equal(run.attempts[0].status, 'failed');
  assert.ok(run.attempts[1].error.trim());
  validateRun(run);
  writeFileSync(join(dir, 'failed.json'), JSON.stringify(run));
  assert.deepEqual(bench(dir, ['blind', 'failed.json'], 1), blind(run));
});

test('ambiguous designs fail before adapter execution', async () => {
  const method = { id: 'one', version: '1', adapter: 'does-not-exist' };
  const suite = { settings, cases, methods: [method, method], repeats: 1 };
  await assert.rejects(runBenchmark(suite, '.'), /distinct/);
  await assert.rejects(runBenchmark({ ...suite, methods: [method] }, '.'), /two/);
  await assert.rejects(runBenchmark({ ...suite, repeats: 0 }, '.'), /positive/);
  await assert.rejects(runBenchmark({ ...suite, settings: {} }, '.'), /common/);
});

test('the demo separates a missed utility from a shared detection across revisions and splits', t => {
  const { summary, pairs, incomplete } = bench(workspace(t), ['demo']);
  assert.equal(incomplete, false);
  assert.equal(pairs.length, 8);
  assert.equal(summary.length, 4);
  for (const row of summary) {
    const missed = row.method === 'operations' && row.split === 'held-out';
    assert.equal(row.knownRecall, missed ? 0 : 1);
    assert.equal(row.controlFalsePositives, 0);
    assert.equal(row.tokens, 0);
  }
});
