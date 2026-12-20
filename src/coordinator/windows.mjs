import { splitLines } from './assignments.mjs';
import { citations, requireValue } from './evidence.mjs';

// Explicit selections address only files in this packet. Even a full-file
// selection must not hide an invalid range requested alongside it.
function selected(files, selections) {
  const chosen = new Map();
  for (const value of selections) {
    const match = typeof value === 'string' && /^(0|[1-9]\d*)(?::([1-9]\d*)(?:-([1-9]\d*))?)?$/.exec(value);
    requireValue(match, 'Expected INDEX, INDEX:LINE or INDEX:START-END');
    const [, file, first, last] = match;
    const index = Number(file);
    requireValue(index < files.length, 'File index outside packet');
    if (!chosen.has(index)) chosen.set(index, { full: false, ranges: [] });
    const choice = chosen.get(index);
    if (first) choice.ranges.push([Number(first), Number(last ?? first)]);
    else choice.full = true;
  }
  return chosen;
}

function initial(packet) {
  const assess = packet.phase === 'assess';
  const required = new Set([...packet.assigned ?? [], ...packet.raisedPaths?.flat() ?? []]);
  if (!packet.excerpts?.some(e => e.path === packet.focus)) required.add(packet.focus);
  const chosen = new Map();
  const byPath = new Map();
  for (const [index, { path }] of packet.files.entries()) {
    const choice = { full: !assess || required.has(path), ranges: [] };
    chosen.set(index, choice);
    byPath.set(path, choice);
  }
  // Keep the union for comparison, including one-sided and open observations.
  // References outside files can point to the packet's separate excerpts.
  if (assess) {
    for (const { path, start, end } of packet.excerpts ?? []) byPath.get(path)?.ranges.push([start, end]);
    for (const body of [...packet.read, ...packet.check]) {
      for (const { path, start, end } of citations(body)) byPath.get(path)?.ranges.push([start, end]);
    }
  }
  return chosen;
}

function mergeRanges(index, lines, ranges) {
  const merged = [];
  for (const [start, end] of ranges.sort(([a], [b]) => a - b)) {
    requireValue(start >= (lines ? 1 : 0) && start <= end && end <= lines, 'Line range outside packet file ' + index);
    const previous = merged.at(-1);
    if (previous && start <= previous[1] + 1) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function physicalSource(text) {
  const source = splitLines(text);
  if (source.at(-1) === '') source.pop();
  return source;
}

function windows({ path, text }, index, { full, ranges }) {
  const source = physicalSource(text);
  const lines = source.length;
  const merged = mergeRanges(index, lines, ranges);
  const spans = !lines ? [] : full ? [[1, lines, text]] :
    merged.map(([start, end]) => [start, end, source.slice(start - 1, end).join('')]);
  return { index, path, lines, spans };
}

// A saved compact request is sufficient to page or select the spans already
// present. Never substitute a partial span for a request for the entire file.
export function selectDelivered(files, selections) {
  const chosen = selected(files, selections);
  return files.flatMap(({ index, path, lines, spans }) => {
    if (!chosen.has(index)) return [];
    const { full, ranges } = chosen.get(index);
    if (full && lines) ranges.push([1, lines]);
    const selectedSpans = mergeRanges(index, lines, ranges).map(([start, end]) => {
      const match = spans.find(([first, last]) => first <= start && last >= end);
      requireValue(match, 'Missing lines. Use private source lookup for ' + path);
      const [first, last, text] = match;
      const source = physicalSource(text);
      requireValue(source.length === last - first + 1, 'Incomplete source span in saved packet');
      return [start, end, source.slice(start - first, end - first + 1).join('')];
    });
    return [{ index, path, lines, spans: selectedSpans }];
  });
}

export function sourceWindows(packet, selections = []) {
  requireValue(Array.isArray(selections), 'Expected an array of file selections');
  const chosen = selections.length ? selected(packet.files, selections) : initial(packet);
  return packet.files.flatMap((file, index) => chosen.has(index) ? [windows(file, index, chosen.get(index))] : []);
}
