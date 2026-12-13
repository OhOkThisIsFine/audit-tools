import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readSnapshot } from '../src/snapshot.mjs'

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'git snapshot '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function git(args, input) {
    return execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args
    ], { cwd: root, windowsHide: true, input, encoding: 'utf8' }).trim()
  }
  git(['init', '--quiet'])
  return { root, git }
}

function commandFixture(t, reference) {
  const { root, git } = repository(t)
  const key = join(root, 'expected.json')
  writeFileSync(key, JSON.stringify([reference]))
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
  function runAudit(commit, exit) {
    const run = spawnSync(process.execPath, [
      cli, root, '--ref', commit, '--entry', reference.entry, '--expect', key, '--evidence'
    ], { encoding: 'utf8', windowsHide: true })
    assert.equal(run.status, exit, run.stderr || run.stdout)
    const report = JSON.parse(run.stdout)
    assert.equal(report.commit, commit)
    return report
  }
  return { root, git, runAudit }
}

function commandHistory(t, reference, registration, signature) {
  const { root, git, runAudit } = commandFixture(t, reference)
  const { entry, handler } = reference
  writeFileSync(join(root, entry), registration)
  function revision(expression) {
    const text = `export function ${signature} {\n  return ${expression};\n}`
    writeFileSync(join(root, handler), text)
    git(['add', entry, handler])
    git(['commit', '-qm', expression])
    return { commit: git(['rev-parse', 'HEAD']), text }
  }
  function audit({ commit, text }, exit) {
    const report = runAudit(commit, exit)
    assert.deepEqual(report.gaps, [])
    assert.equal(report.comparison.matched, 1)
    assert.deepEqual(report.operations[0].handler, { path: handler, start: 1, end: 3 })
    assert.deepEqual(report.evidence.filter(block => block.path === handler), [
      { path: handler, start: 1, end: 3, text }
    ])
    return report.comparison.outcomes
  }
  return { revision, audit }
}

test('the same command and handler fail then satisfy one independent return expectation', t => {
  const entry = 'cli.ts'
  const handler = 'worker.ts'
  const name = 'status'
  const { revision, audit } = commandHistory(t, { entry, name, handler, returns: 'ready' },
    "import { status } from './worker.js';\nexport const commands = { status };", 'status()')
  const broken = revision("'busy'")
  const fixed = revision("'ready'")
  const check = { entry, name, expected: 'ready', source: { path: handler, start: 2, end: 2 } }
  assert.deepEqual(audit(broken, 1).mismatched, [{ ...check, actual: 'busy' }])
  assert.deepEqual(audit(fixed, 0).matched, [{ ...check, actual: 'ready' }])
  const outcomes = audit(revision("String('ready')"), 1)
  assert.equal(outcomes.unknown.length, 1)
  assert.deepEqual(outcomes.matched, [])
  assert.deepEqual(outcomes.mismatched, [])
})

test('an awaited step can use the wrong executor even when the command handler matches', t => {
  const entry = 'cli.ts'
  const handler = 'synthesize.ts'
  const name = 'synthesize'
  const expected = {
    from: 'steps.ts', name: 'runStep', options: { mode: 'executor', preferredExecutor: 'synthesis_executor' }
  }
  const { root, git, runAudit } = commandFixture(t, { entry, handler, name, awaits: expected })
  writeFileSync(join(root, entry), "import { synthesize } from './synthesize.js';\nexport const commands = { synthesize };")
  writeFileSync(join(root, 'steps.ts'), "throw Error('must not run');\nexport async function runStep(argv, options) {}")
  function revision(executor) {
    writeFileSync(join(root, handler), `import { runStep } from './steps.js';
export async function synthesize(argv) {
  await runStep(argv, {
    mode: 'executor', preferredExecutor: ${executor}
  });
}`)
    git(['add', entry, handler, 'steps.ts'])
    git(['commit', '-qm', executor])
    return git(['rev-parse', 'HEAD'])
  }
  const wrong = revision("'synthesis_narrative_executor'")
  const fixed = revision("'synthesis_executor'")
  const dynamic = revision('argv[0]')
  const empty = { matched: [], mismatched: [], unknown: [] }
  function audit(commit, exit) {
    const { comparison, gaps } = runAudit(commit, exit)
    assert.deepEqual(gaps, [])
    assert.equal(comparison.matched, 1)
    assert.deepEqual(comparison.outcomes, empty)
    return comparison.calls
  }
  const check = { entry, name, expected, source: { path: handler, start: 3, end: 5 } }
  const actual = { ...expected, options: { mode: 'executor', preferredExecutor: 'synthesis_narrative_executor' } }
  assert.deepEqual(audit(wrong, 1), { ...empty, mismatched: [{ ...check, actual }] })
  assert.deepEqual(audit(fixed, 0), { ...empty, matched: [{ ...check, actual: expected }] })
  const calls = audit(dynamic, 1)
  const { reason } = calls.unknown[0]
  assert.ok(reason)
  assert.deepEqual(calls, { ...empty, unknown: [{ ...check, reason }] })
})

test('a named re-export must reach the expected handler even when both return the same value', t => {
  const reference = { entry: 'cli.ts', name: 'force', handler: 'worker.ts' }
  const { root, git, runAudit } = commandFixture(t, { ...reference, returns: 'ready' })
  writeFileSync(join(root, 'cli.ts'),
    "import { cmdForce as run } from './alias.js';\nexport const commands = { force: run };")
  for (const file of ['worker.ts', 'other.ts']) {
    writeFileSync(join(root, file), "export function cmdRun() { return 'ready'; }")
  }
  function revision(target) {
    const text = `export { cmdRun as cmdForce } from './${target}.js';`
    writeFileSync(join(root, 'alias.ts'), text)
    git(['add', 'cli.ts', 'alias.ts', 'worker.ts', 'other.ts'])
    git(['commit', '-qm', target])
    return { commit: git(['rev-parse', 'HEAD']), text }
  }
  const wrong = revision('other')
  const fixed = revision('worker')
  const { comparison } = runAudit(wrong.commit, 1)
  assert.deepEqual(comparison.mismatched, [{ ...reference, actual: 'other.ts' }])
  assert.deepEqual(comparison.outcomes.unknown.map(row => row.name), ['force'])
  const report = runAudit(fixed.commit, 0)
  assert.equal(report.comparison.matched, 1)
  assert.equal(report.comparison.outcomes.matched[0].actual, 'ready')
  const alias = { path: 'alias.ts', start: 1, end: 1 }
  assert.deepEqual(report.operations[0].reExports, [alias])
  assert.deepEqual(report.evidence.find(block => block.path === alias.path), { ...alias, text: fixed.text })
})

test('registry writes cannot leave a stale command match', async t => {
  const entry = 'commands.js'
  const { root, git, runAudit } = commandFixture(t, { entry, name: 'status', handler: entry, returns: 'ready' })
  function revision(change) {
    writeFileSync(join(root, entry), `export const commands = { status: () => 'ready' };\n${change}`)
    git(['add', entry])
    git(['commit', '-qm', change || 'original'])
    return git(['rev-parse', 'HEAD'])
  }
  const original = revision('')
  for (const change of [
    "commands.status = () => 'busy';", 'delete commands.status;',
    'function clear(a = delete commands.status) { const commands = {}; } clear();'
  ]) {
    await t.test(change, () => {
      const { gaps, inventory, comparison } = runAudit(revision(change), 1)
      assert.deepEqual(gaps.map(({ path, line }) => [path, line]), [[entry, 2]])
      assert.equal(inventory.registrations, 1)
      assert.equal(inventory.assigned, 0)
      assert.equal(comparison.matched, 0)
      assert.deepEqual(comparison.outcomes.matched, [])
      assert.deepEqual(comparison.outcomes.mismatched, [])
      assert.deepEqual(comparison.outcomes.unknown.map(row => row.name), ['status'])
    })
  }
  assert.equal(runAudit(original, 0).comparison.outcomes.matched[0].actual, 'ready')
})

test('independent input cases expose a formatter that always returns zero', t => {
  const entry = 'cli.ts'
  const handler = 'format.ts'
  const name = 'show'
  const cases = [{ args: [0], returns: '0' }, { args: [42], returns: '42' }]
  const { revision, audit } = commandHistory(t, { entry, name, handler, cases },
    "import { format } from './format.js';\nexport const commands = { show: format };",
    'format(value: number): string')
  const broken = revision("'0'")
  const fixed = revision('String(value)')
  const indirect = revision('helper(value)')
  const source = { path: handler, start: 2, end: 2 }
  const zero = { entry, name, args: [0], expected: '0', actual: '0', source }
  const answer = { entry, name, args: [42], expected: '42', actual: '42', source }
  assert.deepEqual(audit(broken, 1), {
    matched: [zero], mismatched: [{ ...answer, actual: '0' }], unknown: []
  })
  assert.deepEqual(audit(fixed, 0), { matched: [zero, answer], mismatched: [], unknown: [] })
  const outcomes = audit(indirect, 1)
  assert.deepEqual(outcomes.matched, [])
  assert.deepEqual(outcomes.mismatched, [])
  assert.deepEqual(outcomes.unknown.map(({ args, expected, reason }) => {
    assert.ok(reason)
    return { args, returns: expected }
  }), cases)
})

test('resolves the revision once and reads only the committed source tree', async t => {
  const { root, git } = repository(t)
  const dir = join(root, 'lib')
  mkdirSync(dir)
  const paths = ['-name.js', 'a.jsx', 'b.ts', 'c.tsx', 'd.mjs', 'e.mts', 'f.cjs', '空 白.cts']
  const expected = new Map()
  for (const path of paths) {
    const contents = path === 'b.ts' ? '' : `throw Error('🐙 ${path}')\r\n`
    writeFileSync(join(dir, path), contents)
    expected.set('lib/' + path, contents)
  }
  writeFileSync(join(root, 'package.json'), '{}')
  git(['add', '.'])
  git(['commit', '-qm', 'first'])
  const first = git(['rev-parse', 'HEAD'])
  const file = join(dir, 'b.ts')
  writeFileSync(file, 'export default 42')
  git(['commit', '-qam', 'second'])
  writeFileSync(file, 'dirty')
  git(['add', '.'])
  writeFileSync(file, 'dirtier')
  writeFileSync(join(dir, 'untracked.ts'), 'untracked')

  assert.deepEqual(await readSnapshot(root, 'HEAD~1'), {
    commit: first, files: expected, tracked: paths.length + 1, excluded: 1, gaps: []
  })
  const head = await readSnapshot(dir)
  expected.set('lib/b.ts', 'export default 42')
  assert.equal(head.commit, git(['rev-parse', 'HEAD']))
  assert.deepEqual(head.files, expected)
  await assert.rejects(readSnapshot(root, '--help'), /Invalid Git revision/)
})

test('identifies unreadable source and skips symlinks and submodules without a checkout', async t => {
  const { root, git } = repository(t)
  git(['commit', '--allow-empty', '-qm', 'base'])
  const base = git(['rev-parse', 'HEAD'])
  const blob = input => git(['hash-object', '-w', '--stdin'], input)
  const valid = blob('a\nβ')
  const odd = 'a\tb\nc.ts'
  const tree = git(['mktree', '-z'], Buffer.concat([
    Buffer.from(`100644 blob ${valid}\t${odd}\0`),
    Buffer.from(`100644 blob ${blob(Buffer.from([255]))}\tbad.js\0`),
    Buffer.from(`100644 blob ${blob('a\0b')}\tbinary.ts\0`),
    Buffer.from(`120000 blob ${blob('../../outside')}\tlink.js\0`),
    Buffer.from(`160000 commit ${base}\tmodule\0`),
    Buffer.from(`100644 blob ${valid}\t`), Buffer.from([255]), Buffer.from('.js\0')
  ]))
  const commit = git(['commit-tree', tree, '-m', 'mixed'])
  const snapshot = await readSnapshot(root, commit)
  assert.deepEqual(snapshot.files, new Map([[odd, 'a\nβ']]))
  assert.equal(snapshot.tracked, 6)
  assert.equal(snapshot.excluded, 5)
  const gaps = new Map(snapshot.gaps.map(({ path, line, reason }) => {
    assert.equal(line, 1)
    return [path, reason]
  }))
  assert.match(gaps.get('bad.js'), /UTF-8/)
  assert.match(gaps.get('binary.ts'), /NUL/)
  assert.match(gaps.get('link.js'), /symlink/)
  assert.match(gaps.get('module'), /submodule/)
  assert.match(gaps.get('<hex:ff2e6a73>'), /UTF-8/)
})
