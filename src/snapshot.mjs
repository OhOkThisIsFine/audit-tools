import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'

export const isScriptFile = path => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)

// Use raw objects, never checkout filters, text conversions or replacement refs.
function git(root, args, input) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key]
  }
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, env, input, windowsHide: true, maxBuffer: Infinity, stdio: 'pipe'
  })
}

// ls-tree -z leaves every path byte intact, including tabs and newlines.
function* entries(tree) {
  for (let start = 0; start < tree.length;) {
    const tab = tree.indexOf(9, start)
    const end = tree.indexOf(0, start)
    if (tab < start || end <= tab) throw new Error('Malformed git ls-tree output')
    const [mode, type, oid] = tree.toString('ascii', start, tab).split(' ')
    yield { mode, type, oid, name: tree.subarray(tab + 1, end) }
    start = end + 1
  }
}

// Batch requests contain object IDs only. Blob sizes count bytes, not characters.
function* blobs(root, selected) {
  if (!selected.length) return
  const input = selected.map(({ oid }) => oid + '\n').join('')
  const output = git(root, ['cat-file', '--batch'], input)
  let offset = 0
  for (const { path, oid } of selected) {
    const newline = output.indexOf(10, offset)
    const [id, type, size] = output.toString('ascii', offset, newline).split(' ')
    const end = newline + 1 + Number(size)
    if (newline < 0 || id !== oid || type !== 'blob' || output[end] !== 10) {
      throw new Error(`Could not read Git blob ${oid} for ${path}`)
    }
    yield { path, data: output.subarray(newline + 1, end) }
    offset = end + 1
  }
}

export async function readSnapshot(root, revision = 'HEAD', { allText = false } = {}) {
  if (typeof revision !== 'string' || !revision || revision.startsWith('-') || revision.includes('\0')) {
    throw new Error('Invalid Git revision')
  }
  const commit = git(root, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]).toString().trim()
  const tree = git(root, ['ls-tree', '--full-tree', '-r', '-z', commit])
  const files = new Map()
  const gaps = []
  const gap = (path, reason) => gaps.push({ path, line: 1, reason })
  const selected = []
  let tracked = 0
  for (const { mode, type, oid, name } of entries(tree)) {
    tracked++
    if (!isUtf8(name)) {
      gap(`<hex:${name.toString('hex')}>`, 'Path is not valid UTF-8')
      continue
    }
    const path = name.toString()
    if (type === 'commit') gap(path, 'Git submodule contents are outside this snapshot')
    else if (!allText && !isScriptFile(path)) continue
    else if (mode === '120000') gap(path, 'Source symlink was not followed')
    else selected.push({ path, oid })
  }
  for (const { path, data } of blobs(root, selected)) {
    if (!isUtf8(data)) gap(path, 'Source is not valid UTF-8')
    else if (data.includes(0)) gap(path, 'Source contains a binary NUL byte')
    else files.set(path, data.toString())
  }
  return { commit, files, tracked, excluded: tracked - files.size, gaps }
}
