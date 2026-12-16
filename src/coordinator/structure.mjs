import { nonempty, onlyFields, requireValue } from './evidence.mjs';

export const identify = `Inventory the focus directly from its contents, including embedded languages. Add structure:{kind,basis,units} to the same reply. Give a brief source-specific basis. For code or behavior-bearing data use kind "source" and list functions, other executable bodies and distinct operations as ["function" or "expression",firstLine,lastLine,label]. Distinguish operations sharing a line in the label. For purely passive text explain why there is no executable behavior and use kind "passive" and units:[]. If unsure use kind "unknown" and preserve any candidates. Include a paragraph explaining the overall structure with a citation spanning the entire focus file.`;

export const reconcile = `Check both inventories against the original file. Keep all candidate bodies and operations, including anything noticed by only one reader. Identify any omission in leads. Credit the separate structure ID only if both classifications agree, the structure is understood and your conclusion explains why the combined inventory accounts for the file. Each body and operation requires its own credit. Leave structure uncredited for unknown or conflicting classifications.`;

export const supplement = `If a dialect, macro, embedded language or other behavior may escape ordinary parsing, add just those candidates as extraUnits:[["function" or "expression",firstLine,lastLine,label]].`;

export function validateStructure(value, lineCount) {
  onlyFields(value, ['kind', 'basis', 'units']);
  const { kind, basis, units } = value;
  requireValue(['source', 'passive', 'unknown'].includes(kind) && nonempty(basis) && Array.isArray(units),
    'Expected a source, passive or unknown structure with basis and units');
  requireValue(kind !== 'source' || units.length, 'Source needs at least one structural unit');
  requireValue(kind !== 'passive' || !units.length, 'Passive text cannot declare executable units');
  validateUnits(units, lineCount);
}

export function validateUnits(units, lineCount) {
  requireValue(Array.isArray(units), 'Expected a list of source units');
  const seen = new Set();
  for (const row of units) {
    requireValue(Array.isArray(row) && row.length === 4, 'Expected kind, first line, last line and label');
    const [type, start, end, label] = row;
    requireValue(['expression', 'function'].includes(type) && nonempty(label) &&
      Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end <= lineCount,
    'Invalid source unit or span outside focus');
    const key = JSON.stringify([type, start, end, label.trim()]);
    requireValue(!seen.has(key), 'Distinguish units that share lines');
    seen.add(key);
  }
}

// Materialize only after both answers have been sealed. Keep candidates across
// retries and retain different descriptions of the same span for assessment.
export function additions(focus, structures, existing, firstId) {
  const key = u => JSON.stringify([u.kind, u.start, u.end, u.label]);
  const known = new Set(existing.map(key));
  const extra = [];
  for (const { units } of structures) {
    for (const [kind, start, end, label] of units) {
      const candidate = { kind, start, end, label: label.trim() + ' ' + start + '-' + end };
      const signature = key(candidate);
      if (known.has(signature)) continue;
      known.add(signature);
      extra.push({ id: 'u' + (firstId + extra.length).toString(36), path: focus, ...candidate });
    }
  }
  return extra;
}
