import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { planReview, compareInventory } from '../src/plan.mjs';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('the documented example binds every expected command and shares its implementation', () => {
  const files = new Map(['examples/commands.ts', 'examples/format.ts'].map(path => [path, read(path)]));
  const plan = planReview({ files, tracked: files.size, excluded: 0, commit: 'example', gaps: [] }, { evidence: true });
  assert.deepEqual(plan.gaps, []);
  const result = compareInventory(plan, JSON.parse(read('examples/expected.json')));
  assert.equal(result.matched, 2);
  assert.equal(result.additional.length, 0);
  assert.equal(plan.evidence.filter(row => row.path === 'examples/format.ts').length, 1);
});

test('new agent instructions and quick start resolve in the checkout', () => {
  assert.match(read('AGENTS.md'), /Operation Auditor/);
  assert.match(read('CLAUDE.md'), /Operation Auditor/);
  const command = 'node src/cli.mjs . --entry examples/commands.ts --expect examples/expected.json --evidence';
  assert.ok(read('README.md').includes(command));
  assert.match(read('src/cli.mjs'), /--entry/);
});
