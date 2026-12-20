import { ranges } from './evidence.mjs';
import { compactChecklist } from './checklist.mjs';

// A job owns two sealed accounts. Reader requests for source are private.
export function job(focus, units, paths = [focus], parent = '', lead = null) {
  return {
    focus, units, paths, parent, lead, question: lead?.question ?? '',
    sources: { read: new Set(paths), check: new Set(paths) },
    slices: { read: [], check: [] },
    receipts: {}, excerpts: [], structures: {}, raised: [], reconsider: [],
    readings: { read: [], check: [] }, caseParagraphs: {},
  };
}

export function targets(units) {
  return {
    lines: ranges(units.filter(u => u.kind === 'line').map(u => u.start)),
    checklist: compactChecklist(units),
  };
}

export function splitLines(text) {
  return text.match(/[^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$)/g);
}

// Expand context without restoring credit for already checked work. Prefer
// the innermost enclosing body and otherwise the enclosing operation.
export function residual(file, units, parent, inventory) {
  const paths = [file.path, ...units.filter(u => u.kind === 'interaction').map(u => u.target)];
  const work = job(file.path, units, paths, parent);
  if (paths.length > 1 || units.some(u => u.kind === 'module' || u.kind === 'structure')) return work;
  const bodies = inventory.filter(u => u.kind === 'function');
  const operations = inventory.filter(u => u.kind === 'expression' && u.start < u.end);
  const spans = [];
  for (const u of units) {
    const enclosing = list => list.reduce((best, next) => next.start <= u.start && u.end <= next.end &&
      (!best || next.end - next.start < best.end - best.start) ? next : best, null);
    const { start, end } = enclosing(bodies) ?? enclosing(operations) ?? u;
    spans.push({ start, end });
  }
  const merged = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && span.start <= last.end + 1) last.end = Math.max(last.end, span.end);
    else merged.push(span);
  }
  const lines = splitLines(file.text);
  work.excerpts = merged.map(({ start, end }) => ({
    path: file.path, start, end, text: lines.slice(start - 1, end).join(''),
  }));
  work.sources.read.clear();
  work.sources.check.clear();
  return work;
}
