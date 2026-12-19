import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireValue } from './evidence.mjs';

// One lookup per reader. Source names are keys in the frozen inventory, never
// filesystem arguments. Reject the entire request before recording any reads.
export function createLookup(files, dir = undefined, requestId = undefined) {
  const index = new Map(files.map(({ path, text }) => [path, text]));
  const seen = new Set();
  function lookup(paths) {
    const names = Array.isArray(paths) ? [...paths] : [];
    requireValue(names.length && names.every(path => index.has(path)), 'Request exact paths from the frozen snapshot');
    if (dir) record(directory(dir, requestId), names);
    for (const path of names) seen.add(path);
    return names.map(path => ({ path, text: index.get(path) }));
  }
  Object.defineProperty(lookup, 'paths', { get: () => [...seen] });
  return lookup;
}

function directory(dir, requestId) {
  requireValue(typeof requestId === 'string' && /^[a-f0-9]{64}$/.test(requestId), 'Invalid lookup requestId');
  return join(dir, 'source-' + requestId);
}

// The CLI checks the reservation before entering here. Lookups need only the
// frozen inventory and its identity, not a replay of other reviewers' work.
export function readFrozen(dir, requestId, paths, expectedHash = undefined) {
  const { frozen, hash } = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8'));
  requireValue(frozen && (expectedHash === undefined || expectedHash === hash) &&
    hash === createHash('sha256').update(JSON.stringify(frozen)).digest('hex'), 'Changed snapshot');
  return createLookup(frozen.item.files, dir, requestId)(paths);
}

// Persist offered paths before returning the source. This includes automatic
// readers whose reply may need manual reconciliation after an interruption.
function record(root, paths) {
  mkdirSync(root, { recursive: true });
  const name = join(root, randomUUID());
  const tmp = name + '.tmp';
  writeFileSync(tmp, JSON.stringify(paths), { flag: 'wx', flush: true });
  try { linkSync(tmp, name + '.json'); } finally { unlinkSync(tmp); }
}

// A crash during a write must never leave partial input for submission.
export function consulted(dir, requestId) {
  const root = directory(dir, requestId);
  if (!existsSync(root)) return [];
  const seen = new Set();
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.json')) continue;
    const paths = JSON.parse(readFileSync(join(root, name), 'utf8'));
    requireValue(Array.isArray(paths) && paths.length && paths.every(p => typeof p === 'string'),
      'Invalid source lookup record');
    for (const path of paths) seen.add(path);
  }
  return [...seen].sort();
}

// One private IPC channel per reader, including concurrent source lookups.
// Remove the listeners when idle so they don't keep the subprocess alive.
const pending = new Map();
function receive({ id, files = undefined, error }) {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  if (!pending.size) {
    process.off('message', receive);
    process.off('disconnect', disconnected);
  }
  if (error) request.reject(new Error(error));
  else request.resolve(files);
}
function disconnected() {
  for (const id of pending.keys()) receive({ id, error: 'Coordinator disconnected' });
}

export async function readSource(paths) {
  requireValue(process.connected && process.send, 'Source lookup requires a coordinator reader');
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    if (!pending.size) {
      process.on('message', receive);
      process.once('disconnect', disconnected);
    }
    pending.set(id, { resolve, reject });
    const failed = err => { if (err) receive({ id, error: err.message }); };
    try { process.send({ id, paths }, failed); } catch (err) { failed(err); }
  });
}
