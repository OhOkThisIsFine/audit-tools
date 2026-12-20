import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nonempty, onlyFields, requireValue } from './evidence.mjs';
import { dependencyIndex, mergeRanges, selectSource } from './selection.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const pathQuery = q => Object.hasOwn(q ?? {}, 'paths');

// A filename match never becomes a source request. Both parts use the
// same reviewer-specific index and must succeed before a single receipt.
function planLookup(index, queries) {
  const terms = [], whole = [], selectors = [];
  const exact = 'Request exact paths from the frozen snapshot';
  requireValue(Array.isArray(queries) && queries.length, exact);
  for (const q of queries) {
    if (typeof q === 'string') {
      requireValue(index.has(q), exact);
      whole.push(q);
    } else if (pathQuery(q)) {
      onlyFields(q, ['paths']);
      requireValue(typeof q.paths === 'string', 'Expected a literal path substring');
      terms.push(q.paths);
    } else {
      requireValue(q && typeof q === 'object' && !Array.isArray(q), exact);
      selectors.push(q);
    }
  }
  requireValue(terms.length || !whole.length || !selectors.length, exact);
  return { terms, whole, selectors };
}

// One lookup per reader. Source names are keys in the frozen inventory, never
// filesystem arguments. Reject the entire request before recording any reads.
export function createLookup(files, dir = undefined, requestId = undefined,
  dependencies = dependencyIndex(() => ({ definitions: [], calls: [] }))) {
  const index = new Map(files.map(({ path, text }) => [path, text]));
  const seen = new Set();
  const slices = [];
  function lookup(queries) {
    const { terms, whole, selectors } = planLookup(index, queries);
    const paths = terms.length
      ? [...index.keys()].filter(path => terms.some(term => path.includes(term))).sort()
      : undefined;
    if (!whole.length && !selectors.length) return paths;

    // Even a selector covered by a whole file must pass range validation.
    const full = new Set(whole);
    const spans = selectors.length ? selectSource(index, dependencies, selectors, full) : [];
    const ranges = spans.map(({ path, start, end }) => ({ path, start, end }));
    const files = (paths ? [...full] : whole).map(path => ({ path, text: index.get(path) }));
    const rows = [...files, ...spans];
    if (dir && rows.length) record(directory(dir, requestId), [...full, ...ranges]);
    for (const path of full) seen.add(path);
    for (const range of ranges) slices.push(range);
    return paths ? { paths, files: rows } : rows;
  }
  Object.defineProperty(lookup, 'paths', { get: () => [...seen] });
  Object.defineProperty(lookup, 'ranges', { get: () => mergeRanges(slices) });
  return lookup;
}

function directory(dir, requestId) {
  requireValue(typeof requestId === 'string' && /^[a-f0-9]{64}$/.test(requestId), 'Invalid lookup requestId');
  return join(dir, 'source-' + requestId);
}

// Check the same reservation on both the fast lookup path and journal replay.
export function readReservation(path) {
  const { digest, ...sent } = read(path);
  requireValue(digest === createHash('sha256').update(JSON.stringify(sent)).digest('hex'),
    'Changed dispatch marker for outstanding reservation');
  return sent;
}

// A lookup does not need to reconstruct the entire review journal.
function manualReservation(dir, requestId) {
  requireValue(typeof requestId === 'string' && /^[a-f0-9]{64}$/.test(requestId), 'Invalid requestId');
  const marker = join(dir, 'sent-' + requestId + '.json');
  requireValue(existsSync(marker), 'No outstanding reservation for this requestId');
  const sent = readReservation(marker);
  requireValue(sent.requestId === requestId && ['read', 'check', 'assess'].includes(sent.phase) &&
    sent.dispatch.channel === 'manual' && nonempty(sent.snapshot), 'Expected a reserved manual reviewer');
  if (sent.phase === 'assess') requireValue(Array.isArray(sent.paths), 'Missing assessor packet paths');
  // An accepted reply retires the ID even if cleanup left the marker behind.
  const { ordinal } = sent;
  requireValue(Number.isSafeInteger(ordinal) && ordinal >= 0, 'Invalid reservation offset');
  for (let i = ordinal; ; i++) {
    const path = join(dir, i + '.json');
    if (!existsSync(path)) break;
    requireValue(read(path).reply?.requestId !== requestId, 'No outstanding reservation for this requestId');
  }
  return sent;
}

// Check even a request that produces no queries, e.g. no named targets.
export function verifyPacket(dir, packet) {
  const sent = manualReservation(dir, packet?.requestId);
  requireValue(sent.dispatch.packetDigest === createHash('sha256').update(JSON.stringify(packet)).digest('hex'),
    'Saved packet differs from the reserved request');
}

export function sourceFor(dir, requestId, paths) {
  const sent = manualReservation(dir, requestId);
  return readFrozen(dir, requestId, paths, sent.snapshot, sent.phase === 'assess' ? new Set(sent.paths) : undefined);
}

// The frozen manifest binds the parser output independently of the source.
export function readDependencies(dir, expectedHash) {
  const data = readFileSync(join(dir, 'dependencies.json'));
  requireValue(createHash('sha256').update(data).digest('hex') === expectedHash, 'Changed dependency index');
  return JSON.parse(data.toString('utf8'));
}

// The CLI checks the reservation before entering here. Lookups need only the
// frozen inventory and its identity, not a replay of other reviewers' work.
export function readFrozen(dir, requestId, paths, expectedHash = undefined, allowed = undefined) {
  const { frozen, hash } = read(join(dir, 'snapshot.json'));
  requireValue(frozen && (expectedHash === undefined || expectedHash === hash) &&
    hash === createHash('sha256').update(JSON.stringify(frozen)).digest('hex'), 'Changed snapshot');
  // Older coordinators only understand path receipts. Never append range
  // records to a journal that cannot replay them, even for literal searches.
  if (Array.isArray(paths) && paths.some(p => typeof p === 'object')) {
    requireValue(nonempty(frozen.dependencyDigest), 'Targeted lookup requires a new review journal');
    // Older readers of source receipts expect homogeneous arrays.
    if (paths.some(pathQuery) && paths.some(q => !pathQuery(q))) {
      requireValue(frozen.version >= 11, 'Combined lookup requires a new review journal');
    }
  }
  const files = allowed ? frozen.item.files.filter(f => allowed.has(f.path)) : frozen.item.files;
  const dependencies = dependencyIndex(() => readDependencies(dir, frozen.dependencyDigest));
  return createLookup(files, dir, requestId, dependencies)(paths);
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
export function deliveries(dir, requestId) {
  const root = directory(dir, requestId);
  if (!existsSync(root)) return { paths: [], ranges: [] };
  const seen = new Set();
  const ranges = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.json')) continue;
    const paths = JSON.parse(readFileSync(join(root, name), 'utf8'));
    requireValue(Array.isArray(paths) && paths.length, 'Invalid source lookup record');
    for (const row of paths) {
      if (typeof row === 'string') {
        seen.add(row);
        continue;
      }
      requireValue(nonempty(row?.path) && Number.isSafeInteger(row.start) && row.start >= 1 &&
        Number.isSafeInteger(row.end) && row.end >= row.start, 'Invalid source lookup record');
      ranges.push(row);
    }
  }
  return { paths: [...seen].sort(), ranges: mergeRanges(ranges) };
}

export function consulted(dir, requestId) {
  const { paths, ranges } = deliveries(dir, requestId);
  return [...new Set([...paths, ...ranges.map(r => r.path)])].sort();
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

async function exchange(message) {
  requireValue(process.connected && process.send, 'Source lookup requires a coordinator reader');
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    if (!pending.size) {
      process.on('message', receive);
      process.once('disconnect', disconnected);
    }
    pending.set(id, { resolve, reject });
    const failed = err => { if (err) receive({ id, error: err.message }); };
    try { process.send({ id, ...message }, failed); } catch (err) { failed(err); }
  });
}

export const readSource = paths => exchange({ paths });
export const validateReply = (draft, preview = false) => exchange({ draft, preview });
