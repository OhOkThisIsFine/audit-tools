import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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
