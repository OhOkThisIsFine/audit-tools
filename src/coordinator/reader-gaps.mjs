import { citations } from './evidence.mjs';
import { mergeRanges } from './selection.mjs';

// A citation can cross several sparse residual ranges. Keep it available
// until its end, even if the first assigned range is already covered.
function gaps(assigned, cited) {
  const missing = [];
  let i = 0;
  for (const [start, end] of assigned) {
    let next = start;
    while (i < cited.length && cited[i].start <= end) {
      const hit = cited[i];
      if (hit.start > next) missing.push([next, hit.start - 1]);
      next = Math.max(next, hit.end + 1);
      if (hit.end > end) break;
      i++;
    }
    if (next <= end) missing.push([next, end]);
  }
  return missing;
}

// Inspect one validated reader's canonical reply. Nothing from another
// reader, a lookup history or the eventual assessment enters this preview.
export function readerGaps(packet, reply) {
  if (!['read', 'check'].includes(packet.phase) || !reply.text) return;
  const { focus, remaining } = packet;
  if (packet.cases && !packet.alongside && !remaining) return;
  const file = packet.files.find(f => f.path === focus);
  const assigned = remaining?.lines ?? file?.spans ??
    packet.excerpts.filter(e => e.path === focus).map(e => [e.start, e.end]);

  // Only an alongside assignment reserves its case paragraphs exclusively
  // for questions. Ordinary residual work may use them for source credit.
  const excluded = new Set(packet.alongside ? reply.caseParagraphs : []);
  const spans = [];
  const parts = reply.text.trim().split(/\r?\n[ \t]*\r?\n+/);
  for (const [index, body] of parts.entries()) {
    if (excluded.has(index) || body.trimStart().startsWith('Open:')) continue;
    const refs = [...citations(body)];
    const paths = new Set(refs.map(r => r.path));
    // Adjacent citations can establish a whole body only within one paragraph.
    for (const span of mergeRanges(refs.filter(r => r.path === focus))) spans.push({ ...span, paths });
  }

  const lines = gaps(assigned, mergeRanges(spans));
  const interactions = [];
  for (const [line, target] of packet.connections ?? []) {
    if (!spans.some(s => s.start <= line && s.end >= line && s.paths.has(target))) interactions.push([line, target]);
  }
  const functions = [], seen = new Set();
  function checkBody(start, end) {
    const key = start + '-' + end;
    if (seen.has(key)) return;
    seen.add(key);
    if (!spans.some(s => s.start <= start && s.end >= end)) functions.push([start, end]);
  }
  for (const [start, end] of packet.functions ?? []) checkBody(start, end);
  for (const [kind, start, end] of reply.structure?.units ?? reply.extraUnits ?? []) {
    if (kind === 'function') checkBody(start, end);
  }
  if (lines.length || interactions.length || functions.length) return {
    ...(lines.length ? { lines } : {}),
    ...(interactions.length ? { interactions } : {}),
    ...(functions.length ? { functions } : {}),
  };
}
