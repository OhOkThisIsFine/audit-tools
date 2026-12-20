import { nonempty, requireValue } from './evidence.mjs';
import { directories } from './paths.mjs';
import { selectDelivered, sourceWindows } from './windows.mjs';

export function reviewGuide(packet, rendered = false) {
  const notes = [];
  if (!rendered) {
    notes.push('Spans [first,last,text] use original lines.');
    if (packet.checklist || packet.remaining?.checklist) {
      notes.push('Rows start with slot. For kind@line, columns are inclusive.');
    }
    if (packet.catalog) notes.push('Catalog [prefix,count]. Join grouped filenames to prefixes.');
    if (packet.anchors) notes.push('Anchors [connection index,[[name,start,end],...]] suggest definitions.');
    if (packet.pairs) notes.push('Pairs [read indexes,check indexes] share cited lines.');
  }
  if (rendered && packet.anchors) notes.push('Verify suggested definitions with private targets() or source lookup.');
  if (packet.connections) notes.push('Organize by use line and target. Cite both in one paragraph. Verify aliases and other cases.');
  if (packet.phase === 'assess') notes.push('Check unmatched evidence too. Expand missing context.');
  notes.push('Private lookup [path] or [{paths:"term"},{find},{symbol},{callers},{path,start,end},{path,enclosing:line}]. Cite only inspected source.');
  return notes.join(' ');
}

// The version 11 wording is part of the digest of every saved dispatch.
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
    notes.push('Catalog directories [prefix,file count]. Search [{paths:"substring"}] or all [{paths:""}]. ' +
      'Join prefix to each name. Cite only inspected source.');
  } else {
    notes.push('Join each directory prefix to its names for private frozen lookup.');
  }
  notes.push('Private lookups [{symbol},{callers},{find},{path,start,end},{path,enclosing:line}], ' +
    'optional path and context. Verify candidates and aliases via literal find or full files [path]. ' +
    'Mix {paths:"term"} with selectors or filenames for {paths,files}.');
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
  // Preserve each role's own evidence and file indices. Put identical inputs
  // first so a unique ID or perspective cannot split a shared JSON prefix.
  const { task, settings, instructions, ...details } = rest;
  return {
    ...(task === undefined ? {} : { task }),
    ...(settings === undefined ? {} : { settings }),
    files: windows,
    ...details,
    ...(assessing || catalog ? {} : { directories: directories(available) }),
    guide: guide(packet, windows),
    instructions, phase, requestId,
  };
}

// Page the actual UTF-8 stream, including a single very long source line.
// A host can join stdout verbatim. No page size is assumed for a new host.
export function viewPage(view, bytes, offset = '0') {
  return textPage(JSON.stringify(view) + '\n', bytes, offset);
}

export function textPage(text, bytes, offset = '0') {
  const size = Number(bytes), start = Number(offset);
  requireValue(/^[1-9]\d*$/.test(bytes) && Number.isSafeInteger(size) &&
    /^(0|[1-9]\d*)$/.test(offset) && Number.isSafeInteger(start), 'Invalid --bytes or --offset');
  const data = Buffer.from(text);
  if (!data.length && start === 0) return { data, next: null };
  const continuation = i => (data[i] & 0xc0) === 0x80;
  requireValue(start < data.length && !continuation(start), 'Invalid UTF-8 byte offset');
  let end = Math.min(start + size, data.length);
  while (end < data.length && continuation(end)) end--;
  requireValue(end > start, 'Increase --bytes to fit the next UTF-8 character');
  return { data: data.subarray(start, end), next: end < data.length ? end : null };
}
