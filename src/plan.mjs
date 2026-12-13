import { discoverCommands, isComparableValue } from './commands.mjs';

// The same handler can implement several operations. Include each source line
// once per packet, even when a handler is written inside its registration.
function sourceBlocks(files, spans, includeText) {
  const byPath = new Map();
  for (const { path, start, end } of spans) {
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push({ start, end });
  }

  const blocks = [];
  let evidenceBytes = 0;
  for (const [path, ranges] of byPath) {
    const lines = files.get(path).split(/\r\n|[\r\n\u2028\u2029]/);
    const merged = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
      else merged.push(range);
    }
    for (const { start, end } of merged) {
      const text = lines.slice(start - 1, end).join('\n');
      evidenceBytes += Buffer.byteLength(text);
      if (includeText) blocks.push({ path, start, end, text });
    }
  }
  return { blocks, evidenceBytes };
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
  for (const command of result.commands) {
    const { name, declaration, handler, reExports, callEvidence } = command;
    if (!handler) continue;
    spans.push(declaration);
    for (const source of reExports ?? []) spans.push(source);
    spans.push(handler);
    if (callEvidence?.importSource) spans.push(callEvidence.importSource);
    for (const source of callEvidence?.reExports ?? []) spans.push(source);
    if (callEvidence?.exportSource) spans.push(callEvidence.exportSource);
    operations.push({
      ...command,
      question: `When ${JSON.stringify(name)} runs through ${declaration.path}, what outcome and state changes does its contract require? Check the implementation and tests, and identify any missing evidence.`,
    });
  }
  if (!result.commands.length && !result.gaps.length) {
    gaps.push({ path: entry ?? '.', line: 1, reason: 'No supported command registry found' });
  }
  const { blocks, evidenceBytes } = sourceBlocks(files, spans, evidence);
  return {
    commit,
    inventory: { tracked, sources: files.size, excluded, registrations: result.commands.length,
      assigned: operations.length, evidenceBytes },
    operations, gaps,
    ...(evidence ? { evidence: blocks } : {}),
  };
}

const identity = (entry, name) => JSON.stringify([entry, name]);

// A misspelled expectation would otherwise silently become a wiring-only check.
function checkFields(object, allowed, key) {
  for (const field of Object.keys(object)) {
    if (!allowed.includes(field)) throw new Error('Unexpected field ' + JSON.stringify(field) + ' for ' + key);
  }
}

function returnChecks(row, key) {
  const constant = Object.hasOwn(row, 'returns');
  if (!Object.hasOwn(row, 'cases')) return constant ? [row] : [];
  if (constant) throw new Error('Choose returns or cases for ' + key);
  if (!Array.isArray(row.cases) || !row.cases.length) {
    throw new Error('Expected a nonempty cases array for ' + key);
  }
  const seen = new Set();
  for (const example of row.cases) {
    if (!Array.isArray(example?.args) || !example.args.every(isComparableValue)) {
      throw new Error('Each case needs an args array of supported primitive values for ' + key);
    }
    checkFields(example, ['args', 'returns'], key);
    const args = JSON.stringify(example.args);
    if (seen.has(args)) throw new Error('Duplicate case args ' + args + ' for ' + key);
    seen.add(args);
  }
  return row.cases;
}

function compareReturn(outcomes, { entry, name }, evidence, { args, returns: expected }) {
  if (!isComparableValue(expected)) {
    throw new Error('Invalid returns for ' + identity(entry, name) +
      '. Use a string, boolean, null, safe integer or finite fraction.');
  }
  const check = { entry, name, ...(args ? { args } : {}), expected };
  if (evidence.reason) {
    outcomes.unknown.push({ ...check, ...evidence });
    return;
  }
  const { source, argumentIndex, conversion } = evidence;
  let actual = evidence.value;
  if (argumentIndex !== undefined) {
    if (!args || argumentIndex >= args.length) {
      outcomes.unknown.push({ ...check, source, reason: 'Missing argument at index ' + argumentIndex });
      return;
    }
    const input = args[argumentIndex];
    actual = conversion === 'String' ? String(input) : input;
  }
  const verdict = actual === expected ? 'matched' : 'mismatched';
  outcomes[verdict].push({ ...check, actual, source });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function compareCall(calls, { entry, name, awaits: expected }, evidence) {
  const key = identity(entry, name);
  if (!isRecord(expected) || ![expected.from, expected.name].every(s => typeof s === 'string' && s.trim()) ||
    !isRecord(expected.options) || Object.hasOwn(expected.options, '__proto__') ||
    !Object.values(expected.options).every(isComparableValue)) {
    throw new Error('Invalid awaits for ' + key + '. Supply from, name and a flat options object of primitive values.');
  }
  checkFields(expected, ['from', 'name', 'options'], key);
  const check = { entry, name, expected };
  if (evidence.reason) {
    calls.unknown.push({ ...check, ...evidence });
    return;
  }
  const { value: actual, source } = evidence;
  const keys = Object.keys(expected.options);
  const matches = actual.from === expected.from && actual.name === expected.name &&
    keys.length === Object.keys(actual.options).length &&
    keys.every(k => Object.hasOwn(actual.options, k) && actual.options[k] === expected.options[k]);
  calls[matches ? 'matched' : 'mismatched'].push({ ...check, actual, source });
}

/** An explicitly scoped key can cover one dispatcher or several. */
export function compareInventory(plan, expected) {
  if (!Array.isArray(expected) || !expected.length) throw new Error('Expected a nonempty array of commands');
  const actual = new Map();
  for (const op of plan.operations) {
    actual.set(identity(op.declaration.path, op.name), op);
  }
  const seen = new Set();
  const missing = [];
  const mismatched = [];
  const outcomes = { matched: [], mismatched: [], unknown: [] };
  let calls;
  for (const row of expected) {
    if (!row || ![row.entry, row.name, row.handler].every(value => typeof value === 'string' && value.trim())) {
      throw new Error('Every reference command needs an entry, name and handler path');
    }
    const { entry, name, handler } = row;
    const key = identity(entry, name);
    checkFields(row, ['entry', 'name', 'handler', 'returns', 'cases', 'awaits'], key);
    if (seen.has(key)) throw new Error('Duplicate reference command: ' + key);
    seen.add(key);
    const op = actual.get(key);
    let unavailable;
    if (!op) {
      missing.push({ entry, name, handler });
      unavailable = { reason: 'Missing operation' };
    } else if (op.handler.path !== handler) {
      mismatched.push({ entry, name, handler, actual: op.handler.path });
      unavailable = { reason: 'Wrong handler path' };
    }
    function evidenceFor(result) {
      if (unavailable) return unavailable;
      return result.reason ? { reason: result.reason, source: result.source ?? op.handler } : result;
    }
    const evidence = evidenceFor(op?.returnEvidence);
    for (const check of returnChecks(row, key)) compareReturn(outcomes, row, evidence, check);
    if (Object.hasOwn(row, 'awaits')) {
      calls ??= { matched: [], mismatched: [], unknown: [] };
      compareCall(calls, row, evidenceFor(op?.callEvidence ?? { reason: 'No supported awaited call' }));
    }
    actual.delete(key);
  }
  const additional = Array.from(actual.values(), op => ({
    entry: op.declaration.path, name: op.name, handler: op.handler.path,
  }));
  return { expected: seen.size, matched: seen.size - missing.length - mismatched.length,
    missing, mismatched, additional, outcomes, ...(calls && { calls }) };
}
