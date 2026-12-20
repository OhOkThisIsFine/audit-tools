import assert from 'node:assert/strict';
import test from 'node:test';
import { boundaries } from '../src/coordinator/boundaries.mjs';
import { planScope, previewScope } from '../src/coordinator/scope.mjs';
import { openSession } from '../src/coordinator/session.mjs';

const snapshot = (...paths) => paths.map(path => Object.freeze({ path, text: '' }));
const paths = files => files.map(f => f.path);

test('preview asks about unconfirmed paths only and returns metadata without source', () => {
  const item = {
    digest: 'frozen', commit: 'commit', excluded: [{ path: 'binary', reason: 'non-text' }],
    files: [
      ...snapshot('archive/needed', 'archive/optional', 'legacy/other'),
      { path: 'active.rule', text: 'private source = "./archive/needed"' },
    ],
  };
  const preview = previewScope(item);
  assert.equal(preview.snapshot, item.digest);
  assert.equal(preview.commit, item.commit);
  assert.deepEqual(preview.excluded, item.excluded);
  assert.doesNotMatch(JSON.stringify(preview), /private source/);
  assert.deepEqual(preview.scopePlan.skipped, []);
  assert.match(preview.scopeQuestion, /2 potentially retired files.*coverage.*narrower audit\?$/);
  const partial = previewScope(item, { retiredPaths: ['legacy'], activeOnly: true });
  assert.match(partial.scopeQuestion, /1 potentially retired file /);
  assert.deepEqual(partial.scopePlan.skipped, ['legacy/other']);
  const confirmed = previewScope(item, { retiredPaths: ['legacy', 'archive/optional'] });
  assert.ok(!('scopeQuestion' in confirmed));
  assert.deepEqual(confirmed.scopePlan.skipped, []);
});

test('component hints adjust priority, preserve all files and retain the original order in each group', () => {
  const files = Object.freeze(snapshot('ARCHIVE/old.policy', 'current/legacy-name', 'src/deprecated/a',
    'src/archived_data/sample', 'legacy/b', 'retired', 'src/archive.mjs', 'src/ArchiveTool/c'));
  const { active, retired, skipped, report } = planScope(files);
  assert.deepEqual(paths(active), ['current/legacy-name', 'src/archived_data/sample', 'src/archive.mjs', 'src/ArchiveTool/c']);
  assert.deepEqual(paths(retired), ['ARCHIVE/old.policy', 'src/deprecated/a', 'legacy/b', 'retired']);
  assert.deepEqual(skipped, []);
  assert.equal(report.limited, false);
  assert.equal(report.candidates.length, retired.length);
  assert.ok(report.candidates.every(c => !c.declared && c.disposition === 'retired' && c.reason));
  assert.match(report.caveat, /deletion/);
  assert.equal(retired[0], files[0]);
});

test('explicit file and directory selectors skip only named paths and only with activeOnly', () => {
  const files = snapshot('keep', 'old/a', 'old/b', 'older/c', 'oldish', 'Old/a', 'one', 'one.ext', 'ARCHIVES/ref');
  const retiredPaths = ['one', 'old/'];
  assert.deepEqual(paths(planScope(files, { retiredPaths }).retired), ['old/a', 'old/b', 'one', 'ARCHIVES/ref']);
  const { active, retired, skipped, report } = planScope(files, { retiredPaths, activeOnly: true });
  assert.deepEqual(paths(active), ['keep', 'older/c', 'oldish', 'Old/a', 'one.ext']);
  assert.deepEqual(paths(retired), ['ARCHIVES/ref']);
  assert.deepEqual(paths(skipped), ['old/a', 'old/b', 'one']);
  assert.deepEqual(report.skipped, paths(skipped));
  assert.equal(report.limited, true);
  assert.deepEqual(report.candidates.filter(c => c.declared).map(c => c.disposition), ['skipped', 'skipped', 'skipped']);
});

test('active references bring back archived files, including transitive uses and cycles in unknown languages', () => {
  const files = [
    { path: 'archive/first.rule', text: 'item: ./second.rule' },
    { path: 'archive/second.rule', text: 'item: ./first.rule' },
    { path: 'archive/unrelated.rule', text: 'item: ../main.rule' },
    { path: 'main.rule', text: 'item: ./archive/first.rule' },
  ];
  const edges = boundaries(files);
  const { active, skipped, report } = planScope(files, { retiredPaths: ['archive'], activeOnly: true }, edges);
  assert.deepEqual(paths(active), ['archive/first.rule', 'archive/second.rule', 'main.rule']);
  assert.deepEqual(paths(skipped), ['archive/unrelated.rule']);
  assert.deepEqual(report.crossings.map(e => e.from), ['archive/first.rule', 'archive/unrelated.rule', 'main.rule']);
  assert.equal(report.candidates[0].disposition, 'active');
  assert.deepEqual(planScope(files, {}, edges).active, active);
});

test('a retained name-only candidate keeps its explicitly listed dependencies in scope', () => {
  const files = snapshot('archive/reference', 'old/sub', 'other');
  const settings = { retiredPaths: ['old'], activeOnly: true };
  const { retired, report } = planScope(files, settings, [{ from: 'archive/reference', to: 'old/sub', line: 1 }]);
  assert.deepEqual(paths(retired), ['archive/reference', 'old/sub']);
  assert.equal(report.limited, false);
  assert.equal(report.crossings.length, 1);
});

test('bad selectors and empty active scopes fail closed', () => {
  const files = snapshot('archive/a', 'b');
  for (const retiredPaths of [null, [], [''], ['unknown'], ['archive', 'typo'], ['archive/*'], ['b/'], 'b', [false]]) {
    assert.throws(() => planScope(files, { activeOnly: true, retiredPaths }), /retiredPaths/);
  }
  assert.throws(() => planScope(files, { activeOnly: true }), /retiredPaths/);
  assert.throws(() => planScope(files, { activeOnly: 'false' }), /activeOnly/);
  assert.throws(() => planScope(files, { activeOnly: true, retiredPaths: ['archive', 'b'] }), /every file/);
});

const task = 'Review the state returned to callers.';
const files = [
  { path: 'archive/status.rule', text: 'state = inactive' },
  { path: 'status.js', text: 'export const state = "ready";' },
];

function assess(session) {
  const { requestId, phase, lines, checklist } = session.next();
  assert.equal(phase, 'assess');
  session.submit({ requestId, facts: [{
    read: 0, check: 0, lines, slots: [[0, checklist.count - 1]],
    conclusion: 'Importing state => callers get ready.',
  }], leads: [] });
}

test('the coordinator prioritizes active files and keeps name-only candidates pending', async () => {
  const session = await openSession(null, { task, files });
  assert.equal(session.report().progress.activePending, 1);
  assert.equal(session.report().progress.retiredPending, 1);
  for (const phase of ['read', 'check']) {
    const packet = session.next();
    assert.equal(packet.focus, 'status.js');
    assert.equal(packet.phase, phase);
    session.submit({ requestId: packet.requestId, text: 'Importing `state` => ready. [status.js:1]' });
  }
  assess(session);
  assert.equal(session.next().focus, 'archive/status.rule');
  assert.ok(session.next().retirementCandidate);
  assert.equal(session.report().progress.activePending, 0);
  assert.equal(session.report().scopeComplete, false);
  assert.equal(session.report().coverage.module.required, 2);
});

test('excluded source remains available as evidence without receiving review credit', async () => {
  const settings = { activeOnly: true, retiredPaths: ['archive'] };
  const session = await openSession(null, { task, files, settings });
  for (const phase of ['read', 'check']) {
    const packet = session.next();
    assert.equal(packet.phase, phase);
    session.submit({ requestId: packet.requestId, need: ['archive/status.rule'] });
    const expanded = session.next();
    assert.ok(expanded.files.some(f => f.path === 'archive/status.rule'));
    session.submit({ requestId: expanded.requestId,
      text: 'Importing `state` => ready [status.js:1] despite `inactive` [archive/status.rule:1].' });
  }
  assess(session);
  const report = session.report();
  assert.equal(report.scopeComplete, true);
  assert.equal(report.complete, false);
  assert.equal(report.scopePlan.limited, true);
  assert.deepEqual(report.scopePlan.skipped, ['archive/status.rule']);
  assert.deepEqual(report.skippedEvidence, ['archive/status.rule']);
  assert.deepEqual(report.coverage.module, { checked: 1, required: 1 });
  assert.equal(report.pending, 0);
  assert.equal(report.progress.retiredPending, 0);
});
