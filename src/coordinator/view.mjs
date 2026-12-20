import { nonempty, requireValue } from './evidence.mjs';
import { selectDelivered, sourceWindows } from './windows.mjs';

// Offline packets from older hosts must retain all their filenames.
// Group consecutive siblings without normalizing, sorting or changing names.
// A prefix includes its final slash. An empty prefix denotes the root.
function directories(paths) {
  const groups = [];
  for (const path of paths) {
    const split = path.lastIndexOf('/') + 1;
    const prefix = path.slice(0, split);
    if (groups.at(-1)?.[0] !== prefix) groups.push([prefix, []]);
    groups.at(-1)[1].push(path.slice(split));
  }
  return groups;
}

function guide(packet, windows) {
  const { phase, catalog, remaining } = packet;
  const checklist = packet.checklist ?? remaining?.checklist;
  const notes = ['Spans [first,last,verbatim text] use original lines. "lines" counts all file lines.'];
  if (checklist?.count) {
    notes.push('Checklist [kind,rows] starts rows with slots.');
    if (checklist.groups.some(([key]) => key.includes('@'))) {
      notes.push('For kind@line, trailing columns are inclusive.');
    }
  }
  if (phase === 'assess') {
    if (windows.some(f => f.lines && (f.spans.length !== 1 || f.spans[0][0] !== 1 || f.spans[0][1] !== f.lines))) {
      notes.push('Expand missing spans for context and contrary evidence.');
    }
  } else if (catalog) {
    notes.push('Catalog directories are [prefix,file count]. Search frozen paths with [{paths:"substring"}] ' +
      'or list all with [{paths:""}]. Names alone cannot support citations.');
  } else {
    notes.push('Join each directory prefix to its names for private frozen lookup.');
  }
  notes.push('Private lookups [{symbol},{callers},{find},{path,start,end},{path,enclosing:line}], ' +
    'optional path and context. Verify candidates and aliases via literal find or full files [path].');
  return notes.join(' ');
}

// Project once, before hashing and dispatch. Also accept saved requests for
// local paging and selections without consulting a checkout or the journal.
export function reviewerView(packet, selections = []) {
  const { requestId, phase, files, available, ...rest } = packet ?? {};
  const assessing = phase === 'assess';
  const catalog = !assessing && available === undefined &&
    Array.isArray(rest.catalog?.directories) && Number.isSafeInteger(rest.catalog.count);
  if (nonempty(rest.guide) && nonempty(requestId) && Array.isArray(files) &&
      files.every((f, i) => f?.index === i && Array.isArray(f.spans)) &&
      (assessing ? rest.catalog === undefined && Array.isArray(rest.read) && Array.isArray(rest.check) :
        ['read', 'check'].includes(phase) && (catalog || Array.isArray(rest.directories)) &&
        rest.read === undefined && rest.check === undefined)) {
    return selections.length ? { requestId, files: selectDelivered(files, selections) } : packet;
  }
  requireValue(nonempty(requestId) && nonempty(rest.focus) && nonempty(rest.instructions) &&
    Array.isArray(files) && files.every(f => nonempty(f?.path) && typeof f.text === 'string') &&
    Array.isArray(rest.excerpts) &&
    (assessing
      ? available === undefined && rest.catalog === undefined && Array.isArray(rest.read) && Array.isArray(rest.check)
      : ['read', 'check'].includes(phase) &&
        (catalog || (rest.catalog === undefined && Array.isArray(available) && available.every(nonempty))) &&
        rest.read === undefined && rest.check === undefined),
  'Expected one original review packet');
  const windows = sourceWindows(packet, selections);
  if (selections.length) return { requestId, files: windows };
  // An excerpt-only focus can now be indexed after a private partial read.
  // Its original excerpts are already included in the assessor's spans.
  if (assessing) rest.excerpts = rest.excerpts.filter(e => !windows.some(f => f.path === e.path));
  return {
    requestId, phase, ...rest,
    guide: guide(packet, windows),
    ...(assessing || catalog ? {} : { directories: directories(available) }),
    files: windows,
  };
}

// Page the actual UTF-8 stream, including a single very long source line.
// A host can join stdout verbatim. No page size is assumed for a new host.
export function viewPage(view, bytes, offset = '0') {
  const size = Number(bytes), start = Number(offset);
  requireValue(/^[1-9]\d*$/.test(bytes) && Number.isSafeInteger(size) &&
    /^(0|[1-9]\d*)$/.test(offset) && Number.isSafeInteger(start), 'Invalid --bytes or --offset');
  const data = Buffer.from(JSON.stringify(view) + '\n');
  const continuation = i => (data[i] & 0xc0) === 0x80;
  requireValue(start < data.length && !continuation(start), 'Invalid UTF-8 byte offset');
  let end = Math.min(start + size, data.length);
  while (end < data.length && continuation(end)) end--;
  requireValue(end > start, 'Increase --bytes to fit the next UTF-8 character');
  return { data: data.subarray(start, end), next: end < data.length ? end : null };
}
