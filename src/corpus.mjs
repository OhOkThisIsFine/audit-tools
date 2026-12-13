import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { readSnapshot } from './snapshot.mjs'

function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== names.length || !names.every(name => Object.hasOwn(value, name))) {
    throw new Error('Expected case data with fields ' + names.join(', '))
  }
}

function text(value) {
  return typeof value === 'string' && !/[\0\uD800-\uDFFF]/u.test(value)
}

function required(value) {
  return text(value) && value.trim().length > 0
}

function inputDigest(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('Expected nonempty case files')
  const hash = createHash('sha256')
  const paths = new Set()
  let previous = ''
  for (const file of files) {
    fields(file, ['path', 'text'])
    const { path, text: source } = file
    if (!required(path) || path.includes('\\') || /^[a-z]:/i.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) {
      throw new Error('Expected a repository-relative file path')
    }
    if (!text(source)) throw new Error('Expected UTF-8 text without NUL bytes in ' + path)
    if (path <= previous) throw new Error('Duplicate or unsorted file path ' + path)
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      if (paths.has(path.slice(0, i))) throw new Error('File is also a directory in ' + path)
    }
    previous = path
    paths.add(path)
    // NUL is excluded from both fields, so boundaries are unambiguous.
    hash.update(path).update('\0').update(source).update('\0')
  }
  return hash.digest('hex')
}

const common = ['id', 'split', 'task']

function checkCases(cases, create) {
  if (!Array.isArray(cases) || !cases.length) throw new Error('Expected nonempty cases')
  const ids = new Set()
  const digests = new Set()
  const splits = new Map()
  for (const item of cases) {
    const git = Object.hasOwn(item ?? {}, 'commit')
    const names = [...common, 'files', 'digest']
    fields(item, git ? [...names, 'commit', 'excluded'] : names)
    if (git) {
      if (!required(item.commit) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.commit) ||
        !Array.isArray(item.excluded)) {
        throw new Error('Invalid Git snapshot metadata')
      }
      for (const gap of item.excluded) {
        fields(gap, ['path', 'reason'])
        if (!required(gap.path) || !required(gap.reason)) throw new Error('Invalid snapshot exclusion')
      }
    }
    if (!required(item.id) || !required(item.task) || !['development', 'held-out'].includes(item.split)) {
      throw new Error('Expected case id, task and a development or held-out split')
    }
    if (ids.has(item.id)) throw new Error('Duplicate case id ' + item.id)
    ids.add(item.id)
    const input = inputDigest(item.files)
    if (splits.has(input) && splits.get(input) !== item.split) {
      throw new Error('Identical snapshot across development and held-out splits')
    }
    splits.set(input, item.split)
    const digest = createHash('sha256').update(item.task).update('\0').update(input).digest('hex')
    if (digests.has(digest)) throw new Error('Duplicate case input ' + item.id)
    digests.add(digest)
    if (create) item.digest = digest
    else if (item.digest !== digest) throw new Error('Case digest mismatch for ' + item.id)
  }
}

export function validateCases(cases) {
  checkCases(cases, false)
}

// Resolve each Git reference once, before any method starts. The runner passes
// only task and files to the method, never the private provenance or split.
export async function freezeCases(cases, baseDir = process.cwd()) {
  if (!Array.isArray(cases)) throw new Error('Expected an array of cases')
  const frozen = []
  for (const item of cases) {
    const inline = Object.hasOwn(item ?? {}, 'files')
    fields(item, inline ? [...common, 'files'] : [...common, 'repository', 'ref'])
    const { id, split, task } = item
    const result = { id, split, task, files: [], digest: '' }
    if (inline) {
      if (!Array.isArray(item.files)) throw new Error('Expected an array of case files')
      for (const file of item.files) {
        fields(file, ['path', 'text'])
        result.files.push({ path: file.path, text: file.text })
      }
    } else {
      if (!required(item.repository) || !required(item.ref)) throw new Error('Expected Git repository and ref')
      const snapshot = await readSnapshot(resolve(baseDir, item.repository), item.ref, { allText: true })
      for (const [path, text] of snapshot.files) result.files.push({ path, text })
      Object.assign(result, {
        commit: snapshot.commit, excluded: snapshot.gaps.map(({ path, reason }) => ({ path, reason })),
      })
    }
    result.files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    frozen.push(result)
  }
  checkCases(frozen, true)
  return frozen
}
