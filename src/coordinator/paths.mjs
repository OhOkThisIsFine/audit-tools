import { requireValue } from './evidence.mjs';

// Preserve the original order even when nested directories split siblings.
// A prefix includes its final slash. An empty prefix denotes the root.
export function directories(paths) {
  const groups = [];
  for (const path of paths) {
    const split = path.lastIndexOf('/') + 1;
    const prefix = path.slice(0, split);
    if (groups.at(-1)?.[0] !== prefix) groups.push([prefix, []]);
    groups.at(-1)[1].push(path.slice(split));
  }
  return groups;
}

const bytes = value => Buffer.byteLength(JSON.stringify(value));

export function compactPaths(paths) {
  const rows = [];
  for (const group of directories(paths)) {
    const [prefix, names] = group;
    // Grouping adds the directory wrapper once and removes the escaped
    // prefix from each name. Subtract the two JSON string quotes.
    if (names.length > 1 && bytes([prefix, []]) < names.length * (bytes(prefix) - 2)) {
      rows.push(group);
    } else {
      for (const name of names) rows.push(prefix + name);
    }
  }
  return rows;
}

export function expandPaths(rows) {
  requireValue(Array.isArray(rows), 'Expected path results');
  const paths = [];
  for (const row of rows) {
    if (typeof row === 'string') {
      requireValue(row.length && !row.endsWith('/'), 'Expected a file path');
      paths.push(row);
      continue;
    }
    requireValue(Array.isArray(row) && row.length === 2, 'Expected a path or directory group');
    const [prefix, names] = row;
    requireValue(typeof prefix === 'string' && prefix.endsWith('/') &&
      Array.isArray(names) && names.length, 'Invalid directory group');
    for (const name of names) {
      requireValue(typeof name === 'string' && name.length && !name.includes('/'), 'Expected a basename');
      paths.push(prefix + name);
    }
  }
  return paths;
}

// Compact only filename results. Full files and source spans pass through.
export function sourceView(results) {
  if (!Array.isArray(results)) return { paths: compactPaths(results.paths), files: results.files };
  return typeof results[0] === 'string' ? compactPaths(results) : results;
}
