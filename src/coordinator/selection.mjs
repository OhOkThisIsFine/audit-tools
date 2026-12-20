import { nonempty, onlyFields, requireValue } from './evidence.mjs';
import { physicalSource } from './windows.mjs';

// A session shares only immutable parser results. Build each map on first
// use so line reads and literal searches also work without a parser index.
export function dependencyIndex(load) {
  let data, definitions, calls, bodies;
  function group(kind, column) {
    data ??= load();
    const map = new Map();
    for (const row of data[kind]) {
      const key = row[column];
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  }
  return {
    get definitions() { return definitions ??= group('definitions', 0); },
    get calls() { return calls ??= group('calls', 0); },
    get bodies() { return bodies ??= group('definitions', 1); },
  };
}

// Keep original path identity and ordering independent of the host's locale.
export function mergeRanges(rows) {
  const sorted = [...rows].sort((a, b) => a.path === b.path ? a.start - b.start : a.path < b.path ? -1 : 1);
  const merged = [];
  for (const { path, start, end } of sorted) {
    const last = merged.at(-1);
    if (last?.path === path && start <= last.end + 1) last.end = Math.max(last.end, end);
    else merged.push({ path, start, end });
  }
  return merged;
}

function selector(query, index) {
  const kind = ['start', 'enclosing', 'symbol', 'callers', 'find'].find(k => Object.hasOwn(query ?? {}, k));
  requireValue(kind, 'Expected a line range, enclosing line, symbol, callers or literal find query');
  onlyFields(query, kind === 'start' ? ['path', 'start', 'end', 'context'] : ['path', kind, 'context']);
  if (Object.hasOwn(query, 'context')) {
    requireValue(Number.isSafeInteger(query.context) && query.context >= 0, 'Expected nonnegative line context');
  }
  const byLine = kind === 'start' || kind === 'enclosing';
  if (byLine || Object.hasOwn(query, 'path')) {
    requireValue(nonempty(query.path) && index.has(query.path), 'Request exact paths from the frozen snapshot');
  }
  if (byLine) {
    requireValue(Number.isSafeInteger(query[kind]) && query[kind] > 0, 'Expected a positive source line');
    if (kind === 'start') {
      requireValue(Number.isSafeInteger(query.end) && query.end >= query.start, 'Invalid source line range');
    }
  } else {
    requireValue(nonempty(query[kind]) && !/[\r\n\u2028\u2029]/.test(query[kind]), 'Expected a single-line search term');
  }
  return kind;
}

// Anonymous functions also enclose lines. Equally narrow candidates overlap
// at the queried line, so their union is itself one contiguous range.
function enclosing(definitions, line) {
  let first = line, last = line, width = Infinity;
  for (const [, , start, end] of definitions) {
    if (start > line || end < line || end - start > width) continue;
    if (end - start < width) {
      width = end - start;
      first = start;
      last = end;
    } else {
      first = Math.min(first, start);
      last = Math.max(last, end);
    }
  }
  return { first, last };
}

// The index is the current request's authority. Dependency rows may describe
// other files in the snapshot. Only materialize text after merging all hits.
export function selectSource(index, dependencies, queries, full = undefined) {
  requireValue(Array.isArray(queries) && queries.length, 'Expected a nonempty array of source queries');
  const cache = new Map(), hits = [], errors = [];
  function lines(path) {
    if (!cache.has(path)) cache.set(path, physicalSource(index.get(path)));
    return cache.get(path);
  }
  for (const query of queries) {
    const kind = selector(query, index);
    const { path, context = 0 } = query;
    const value = query[kind];
    function add(file, start, end) {
      const count = lines(file).length;
      if (!(start >= 1 && end >= start && end <= count)) {
        errors.push('Line range outside frozen source ' + JSON.stringify(file) +
          ' (' + count + ' lines), requested ' + start + '-' + end);
        return;
      }
      if (full?.has(file)) return;
      hits.push({ path: file, start: Math.max(1, start - context), end: Math.min(count, end + context) });
    }
    if (kind === 'start') {
      add(path, value, query.end);
    } else if (kind === 'enclosing') {
      const { first, last } = enclosing(dependencies.bodies.get(path) ?? [], value);
      add(path, first, last);
    } else if (kind === 'find') {
      for (const file of path ? [path] : index.keys()) {
        if (full?.has(file) || !index.get(file).includes(value)) continue;
        lines(file).forEach((line, i) => { if (line.includes(value)) add(file, i + 1, i + 1); });
      }
    } else {
      const rows = kind === 'symbol' ? dependencies.definitions : dependencies.calls;
      for (const [, file, start, end] of rows.get(value) ?? []) {
        if ((!path || file === path) && index.has(file)) add(file, start, end);
      }
    }
  }
  requireValue(!errors.length, errors.join('\n'));
  return mergeRanges(hits).map(({ path, start, end }) => ({
    path, start, end, text: lines(path).slice(start - 1, end).join(''),
  }));
}
