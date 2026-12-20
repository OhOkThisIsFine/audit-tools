import { citations } from './evidence.mjs';

// links() requires the same assigned case on both sides. Unassigned
// paragraphs can match one another, including in a follow-up batch.
function* passages(packet, role) {
  const assigned = new Map();
  for (const [i, index] of (packet.caseParagraphs?.[role] ?? []).entries()) {
    if (index !== null) assigned.set(index, i);
  }
  for (const [index, body] of packet[role].entries()) {
    if (body.trimStart().startsWith('Open:')) continue;
    yield { index, question: assigned.get(index), refs: [...citations(body)] };
  }
}

function candidates(read, byPath) {
  const paths = new Map();
  for (const { path, start, end } of read.refs) {
    for (const right of byPath.get(path) ?? []) {
      if (read.question !== right.question || start > right.end || end < right.start) continue;
      if (!paths.has(right.index)) paths.set(right.index, new Set());
      paths.get(right.index).add(path);
    }
  }
  // Distinct shared paths favor cross-file evidence. Repeating a citation
  // or citing an entire file adds no weight.
  return [...paths.keys()].sort((a, b) => paths.get(b).size - paths.get(a).size || a - b);
}

// Navigation for the assessor only. Overlap establishes neither agreement
// nor eligibility for credit. Keep original paragraph numbers on both sides.
export function citationPairs(packet) {
  if (packet.phase !== 'assess') return [];
  const byPath = new Map();
  for (const { index, question, refs } of passages(packet, 'check')) {
    for (const { path, start, end } of refs) {
      if (!byPath.has(path)) byPath.set(path, []);
      byPath.get(path).push({ index, question, start, end });
    }
  }

  // Repeated evidence needs one lookup and one candidate list, even when
  // many different calculations cite exactly the same source.
  const seen = new Map(), groups = new Map();
  for (const read of passages(packet, 'read')) {
    const key = JSON.stringify([read.question, read.refs]);
    if (!seen.has(key)) {
      const checks = candidates(read, byPath);
      const id = checks.join(',');
      if (checks.length && !groups.has(id)) groups.set(id, [[], checks]);
      seen.set(key, groups.get(id));
    }
    seen.get(key)?.[0].push(read.index);
  }
  return [...groups.values()];
}
