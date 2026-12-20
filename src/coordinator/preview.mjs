import { ranges, selectionSupport } from './evidence.mjs';

// The validator has already checked every selected range. Report omissions
// without interpreting a calculation, filling a child slot or issuing credit.
export function unselected(lines, count, facts) {
  const missing = (key, assigned) => {
    // Keep ranges compressed, including when many facts cover the same span.
    const picked = facts.flatMap(f => f[key] ?? []).sort((a, b) => a[0] - b[0]);
    const rest = [];
    let pos = 0;
    for (const [first, last] of assigned) {
      let next = first;
      while (pos < picked.length && picked[pos][0] <= last) {
        const [start, end] = picked[pos++];
        if (start > next) rest.push([next, start - 1]);
        next = Math.max(next, end + 1);
      }
      if (next <= last) rest.push([next, last]);
    }
    return rest;
  };
  const rest = missing('lines', lines);
  const slots = missing('slots', [[0, count - 1]]);
  return rest.length || slots.length ? { lines: rest, slots } : undefined;
}

// Work in the assessor's local coordinates, including sparse residual lines
// and slots added after the two accounts were sealed. Keep every omission
// visible, even when no fact could support it.
export function previewSelections(work, facts, sourceLines, structureIssue) {
  const lines = new Map(), slots = [];
  for (const unit of work.units) {
    if (unit.kind === 'line') lines.set(unit.start, unit);
    else slots.push(unit);
  }
  const missing = unselected(ranges(lines.keys()), slots.length, facts);
  if (!missing) return;

  const checks = facts.map(fact => selectionSupport(work, fact, sourceLines));
  const groups = new Map();
  function collect(key, getUnit) {
    for (const [start, end] of missing[key]) {
      for (let i = start; i <= end; i++) {
        const unit = getUnit(i);
        if (unit.kind === 'structure' && structureIssue) continue;
        const matches = [];
        for (const [index, supports] of checks.entries()) if (supports?.(unit)) matches.push(index);
        if (!matches.length) continue;
        const id = matches.join(',');
        if (!groups.has(id)) groups.set(id, { facts: matches });
        const spans = groups.get(id)[key] ??= [];
        const last = spans.at(-1);
        if (last && last[1] + 1 === i) last[1] = i;
        else spans.push([i, i]);
      }
    }
  }
  collect('lines', i => lines.get(i));
  collect('slots', i => slots[i]);
  return groups.size ? { ...missing, candidates: [...groups.values()] } : missing;
}
