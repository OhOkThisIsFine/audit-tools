import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { freezeCases, validateCases } from '../src/corpus.mjs'

const description = { id: 'simple', split: 'development', task: 'Review the totals.' }
const files = [{ path: 'z', text: '' }, { path: 'a/b', text: 'π\r\n' }]
const sample = { ...description, files }

test('case identity binds public task and canonical files, independent of metadata and field order', async () => {
  const [a] = await freezeCases([sample])
  const [b] = await freezeCases([{
    ...sample, id: 'other', split: 'held-out', files: [{ text: 'π\r\n', path: 'a/b' }, files[0]],
  }])
  assert.equal(a.digest, b.digest)
  assert.deepEqual(a.files, [...files].reverse())
  assert.notEqual(a.files[0], files[1])
  validateCases(JSON.parse(JSON.stringify([a])))
  assert.throws(() => validateCases([{ ...a, task: 'Another task' }]), /digest/)
  assert.throws(() => validateCases([{ ...a, files: [...a.files].reverse() }]), /unsorted/)
  a.files[0].text = 'π\n'
  assert.throws(() => validateCases([a]), /digest/)
})

test('duplicate IDs, ambiguous cases and reuse across splits are rejected', async () => {
  await assert.rejects(freezeCases([]), /nonempty/)
  await assert.rejects(freezeCases([sample, sample]), /Duplicate case id/)
  await assert.rejects(freezeCases([sample, { ...sample, id: 'other' }]), /Duplicate case input/)
  const other = { ...sample, id: 'other', split: 'held-out', task: 'Read the report.' }
  await assert.rejects(freezeCases([sample, other]), /across.*splits/)
  for (const invalid of [
    { split: 'other' }, { task: '' }, { files: [] }, { repository: '.' },
    { files: [files[0], files[0]] }, { files: [...files, { path: 'a', text: '' }] },
    { files: [{ ...files[0], secret: true }] }, { files: [{ ...files[0], text: 'a\0b' }] },
  ]) await assert.rejects(freezeCases([{ ...sample, ...invalid }]))
  await assert.rejects(freezeCases([{ ...description, repository: '.' }]), /ref/)
  for (const path of ['/a', './a', 'a/../b', 'C:/a', 'a\\b', 'a//b', 'a/', '.git/logs/HEAD', 'a\0b']) {
    await assert.rejects(freezeCases([{ ...description, files: [{ path, text: '' }] }]), /relative/)
  }
})

test('a Git case pins one revision and includes tracked text across languages without a checkout', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'frozen corpus '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (args, input = undefined) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
  ], { cwd, input, encoding: 'utf8', windowsHide: true }).trim()
  git(['init', '--bare', '-q'])
  const tree = entries => git(['mktree', '-z'], entries.join('\0') + '\0')
  const blob = value => git(['hash-object', '-w', '--stdin'], value)
  const path = 'a\tb\n空.py'
  const text = 'raise Exception("never run")\r\n'
  const first = git(['commit-tree', tree(['100644 blob ' + blob('old') + '\told']), '-m', 'previous'])
  const commit = git(['commit-tree', tree([
    '100644 blob ' + blob('') + '\tREADME.md',
    '100755 blob ' + blob(text) + '\t' + path,
    '100644 blob ' + blob(Buffer.from([255])) + '\tinvalid',
    '100644 blob ' + blob('x\0y') + '\tbinary',
    '120000 blob ' + blob('../outside') + '\tlink',
    '160000 commit ' + first + '\tmodule',
  ]), '-p', first, '-m', 'hidden label'])
  git(['update-ref', 'HEAD', commit])
  const spec = { ...description, repository: basename(cwd), ref: 'HEAD' }
  const [frozen] = await freezeCases([spec], dirname(cwd))
  git(['update-ref', 'HEAD', first])
  validateCases([frozen])
  const inline = { ...description, files: [{ path, text }, { path: 'README.md', text: '' }] }
  const [expected] = await freezeCases([inline])
  assert.deepEqual(frozen.files, expected.files)
  assert.equal(frozen.digest, expected.digest)
  assert.equal(frozen.commit, commit)
  assert.throws(() => validateCases([{ ...frozen, commit: [commit] }]), /metadata/)
  assert.throws(() => validateCases([{ ...frozen, excluded: [{ path, reason: '' }] }]), /exclusion/)
  assert.deepEqual(frozen.excluded.map(item => item.path).sort(), ['binary', 'invalid', 'link', 'module'])
  assert.equal(JSON.stringify(frozen).includes('hidden label'), false)
})
