import { discoverCommands } from './commands.mjs';

// The same handler can implement several operations. Include each source line
// once per packet, even when a handler is written inside its registration.
function sourceBlocks(files, spans) {
  const byPath = new Map();
  for (const { path, start, end } of spans) {
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push({ start, end });
  }

  const blocks = [];
  for (const [path, ranges] of byPath) {
    const lines = files.get(path).replace(/\r\n?/g, '\n').split('\n');
    const merged = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
      else merged.push(range);
    }
    for (const { start, end } of merged) {
      const text = lines.slice(start - 1, end).join('\n');
      blocks.push({ path, start, end, text });
    }
  }
  return blocks;
}

/** Build review questions only from the repository, never from an answer key. */
export function planReview(snapshot, { entry = undefined, evidence = false } = {}) {
  const { commit, files, tracked, excluded } = snapshot;
  if (entry !== undefined && !files.has(entry)) {
    throw new Error('Entry is not a readable source in this commit: ' + entry);
  }
  const result = discoverCommands(files, entry);
  const gaps = [...snapshot.gaps, ...result.gaps];
  const operations = [];
  const spans = [];
  for (const { name, declaration, handler } of result.commands) {
    if (!handler) continue;
    spans.push(declaration, handler);
    operations.push({
      name, declaration, handler,
      question: `When ${JSON.stringify(name)} runs through ${declaration.path}, what outcome and state changes does its contract require? Check the implementation and tests, and identify any missing evidence.`,
    });
  }
  if (!result.commands.length && !result.gaps.length) {
    gaps.push({ path: entry ?? '.', line: 1, reason: 'No supported command registry found' });
  }
  const blocks = sourceBlocks(files, spans);
  return {
    commit,
    inventory: { tracked, sources: files.size, excluded, registrations: result.commands.length,
      assigned: operations.length, evidenceBytes: blocks.reduce((n, b) => n + Buffer.byteLength(b.text), 0) },
    operations, gaps,
    ...(evidence ? { evidence: blocks } : {}),
  };
}

const identity = (entry, name) => JSON.stringify([entry, name]);

/** An explicitly scoped key can cover one dispatcher or several. */
export function compareInventory(plan, expected) {
  if (!Array.isArray(expected) || !expected.length) throw new Error('Expected a nonempty array of commands');
  const actual = new Map(plan.operations.map(op => [identity(op.declaration.path, op.name), op]));
  const seen = new Set();
  const missing = [];
  const mismatched = [];
  for (const row of expected) {
    if (!row || ![row.entry, row.name, row.handler].every(value => typeof value === 'string' && value.trim())) {
      throw new Error('Every reference command needs an entry, name and handler path');
    }
    const { entry, name, handler } = row;
    const key = identity(entry, name);
    if (seen.has(key)) throw new Error('Duplicate reference command: ' + key);
    seen.add(key);
    const op = actual.get(key);
    if (!op) missing.push({ entry, name, handler });
    else if (op.handler.path !== handler) mismatched.push({ entry, name, handler, actual: op.handler.path });
  }
  const additional = plan.operations
    .filter(op => !seen.has(identity(op.declaration.path, op.name)))
    .map(op => ({ entry: op.declaration.path, name: op.name, handler: op.handler.path }));
  return { expected: seen.size, matched: seen.size - missing.length - mismatched.length,
    missing, mismatched, additional };
}
