import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { planReview, compareInventory } from '../src/plan.mjs';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('the example checks all three commands and cites the shared formatter once', () => {
  const files = new Map(['examples/commands.ts', 'examples/format.ts'].map(path => [path, read(path)]));
  const plan = planReview({ files, tracked: files.size, excluded: 0, commit: 'example', gaps: [] }, { evidence: true });
  assert.deepEqual(plan.gaps, []);
  const result = compareInventory(plan, JSON.parse(read('examples/expected.json')));
  assert.equal(result.matched, 3);
  assert.deepEqual(result.outcomes.matched.map(check => [check.name, check.args, check.actual]), [
    ['show', [0], '0'], ['show', [42], '42'], ['preview', [-2.5], '-2.5'], ['status', undefined, 'ready'],
  ]);
  assert.deepEqual(result.outcomes.mismatched, []);
  assert.deepEqual(result.outcomes.unknown, []);
  assert.equal(result.additional.length, 0);
  assert.equal(plan.evidence.filter(row => row.path === 'examples/format.ts').length, 1);
});

test('project instructions and quick start agree with the checkout', () => {
  assert.match(read('AGENTS.md'), /Operation Auditor/);
  assert.match(read('CLAUDE.md'), /Operation Auditor/);
  const { name, version, bin } = JSON.parse(read('package.json'));
  const readme = read('README.md');
  assert.ok(readme.includes(`npx ${name}@${version} .`));
  assert.ok(readme.includes(`npm install --global ${name}`));
  assert.ok(readme.includes(`${name} /path/to/repo`));
  assert.ok(readme.includes('node src/cli.mjs bench demo'));
  assert.ok(read('docs/benchmark.md').includes('bench score'));
  assert.ok(read('.github/pack-and-test.sh').includes('bench demo'));
  for (const match of readme.matchAll(/\]\(([^)#]+)\)/g)) assert.ok(read(match[1]).length);
  assert.equal(bin[name], 'src/cli.mjs');
  assert.equal(bin['audit-code'], bin[name]);
  const command = 'node src/cli.mjs . --entry examples/commands.ts --expect examples/expected.json --evidence';
  assert.ok(readme.includes(command));
  assert.match(read('src/cli.mjs'), /--entry/);
});
