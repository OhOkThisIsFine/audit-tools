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
  const required = new Set([packet.focus, ...packet.assigned ?? [], ...packet.raisedPaths?.flat() ?? []]);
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
    for (const body of [...packet.read, ...packet.check]) {
      for (const { path, start, end } of citations(body)) byPath.get(path)?.ranges.push([start, end]);
    }
  }
  return chosen;
}

function windows({ path, text }, index, { full, ranges }) {
  const source = splitLines(text);
  if (source.at(-1) === '') source.pop();
  const lines = source.length;
  const merged = [];
  for (const [start, end] of ranges.sort(([a], [b]) => a - b)) {
    requireValue(start >= (lines ? 1 : 0) && start <= end && end <= lines, 'Line range outside packet file ' + index);
    const previous = merged.at(-1);
    if (previous && start <= previous[1] + 1) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  const spans = !lines ? [] : full ? [[1, lines, text]] :
    merged.map(([start, end]) => [start, end, source.slice(start - 1, end).join('')]);
  return { index, path, lines, spans };
}

export function sourceWindows(packet, selections = []) {
  requireValue(Array.isArray(selections), 'Expected an array of file selections');
  const chosen = selections.length ? selected(packet.files, selections) : initial(packet);
  return packet.files.flatMap((file, index) => chosen.has(index) ? [windows(file, index, chosen.get(index))] : []);
}
