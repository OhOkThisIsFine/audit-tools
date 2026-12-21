import { isDeepStrictEqual } from 'node:util';
import { expandChecklist } from './checklist.mjs';
import { requireValue } from './evidence.mjs';
import { readSource, validateReply } from './lookup.mjs';
import { expandPaths } from './paths.mjs';
import { mergeRanges } from './selection.mjs';
import { reviewGuide, reviewerView } from './view.mjs';
import { physicalSource } from './windows.mjs';
import { unselected } from './preview.mjs';
import { readerGaps } from './reader-gaps.mjs';
import { compileDraft, previewTests } from './test-groups.mjs';
export { unselected };

function numbered(lines, first, last) {
  requireValue(last === undefined || lines.length === last - first + 1, 'Incomplete source span');
  return lines.map((line, i) => (first + i) + ' ' + line.replace(/[\r\n\u2028\u2029]+$/u, '')).join('\n');
}

// All source shapes share the same line numbering. Empty spans on a
// nonempty file are an expansion right, never evidence for an empty file.
function displayFile(file) {
  const { index, path, spans, lines, text, start = 1, end } = file;
  const header = (index === undefined ? '' : '#' + index + ' ') + JSON.stringify(path);
  if (!spans) return header + '\n' + (text === '' ? '(empty)' : numbered(physicalSource(text), start, end));
  const result = [header + ' (' + lines + ' lines)'];
  if (!lines) result.push('(empty)');
  else if (!spans.length) result.push('(no lines delivered)');
  for (const [first, last, body] of spans) result.push(numbered(physicalSource(body), first, last));
  return result.join('\n');
}

function slots(checklist, compact) {
  // Validate the original slot sequence even when rendering grouped rows.
  const entries = expandChecklist(checklist);
  if (compact && checklist.groups.some(([kind]) => kind.includes('@'))) {
    return ['kind@line uses inclusive columns. Every row starts with its slot.',
      ...checklist.groups.flatMap(([kind, items]) => [kind, ...items])].join('\n');
  }
  const rows = [];
  let last;
  for (const [slot, kind, label] of entries) {
    if (kind !== last) rows.push(kind);
    rows.push(slot + ' ' + label);
    last = kind;
  }
  return rows.join('\n');
}

function brief(packet) {
  const { files, excerpts, read, check, checklist, remaining, connections, anchors, pairs, tests,
    instructions, guide: _guide, catalog, ...other } = packet;
  const rows = [instructions, reviewGuide(packet, true), JSON.stringify(other)];
  // Distinguish the outstanding work from the larger source display.
  // Assigning every visible behavior again can recreate settled questions.
  if (!packet.alongside && (packet.cases || remaining)) {
    const scope = [packet.cases && 'listed cases', remaining && 'remaining coverage'].filter(Boolean).join(' and ');
    rows.unshift('Assignment: ' + scope + '. Inspect all relevant context and contrary evidence. ' +
      (packet.cases && !read ? 'Keep each case and its supporting reasoning in its own paragraph. ' : '') +
      'Use literal => outside backticks. Escalate material uncertainty. Do not turn a demonstrated outcome into another question.');
  }
  if (read) rows.push('Inspect all sections: brief, source, accounts, checklist. Revisit a delivered file with source:INDEX.');
  if (catalog) {
    rows.push('Directories (' + catalog.count + ' files)');
    for (const [prefix, n] of catalog.directories) rows.push(n + ' ' + JSON.stringify(prefix));
  }
  if (tests) {
    for (const { read, check, checklist, pairs, ...member } of tests) rows.push('Test ' + JSON.stringify(member));
  }
  if (connections) {
    const targets = new Map(anchors);
    for (const [index, [line, path]] of connections.entries()) {
      const names = targets.get(index) ?? [];
      rows.push('Use ' + line + ' → ' + JSON.stringify(path) +
        names.map(([name, first, last]) => ' ' + name + '@' + first + '-' + last).join(''));
    }
  }
  return rows;
}

function accounts({ read, check, pairs }) {
  const rows = [];
  for (const [role, paragraphs] of Object.entries({ read, check })) {
    paragraphs?.forEach((body, i) => rows.push(role + ' ' + i + ' ' + body));
  }
  if (pairs) rows.push('Shared lines only (read → check)');
  for (const [left, right] of pairs ?? []) rows.push(left + ' → ' + right);
  return rows;
}

function perTest(packet, render) {
  if (!packet.tests) return render(packet);
  return packet.tests.flatMap(part => {
    const lines = render(part);
    return lines.length ? ['Test ' + JSON.stringify(part.focus), ...lines] : [];
  });
}

function inventory({ checklist, remaining }) {
  const rows = [];
  if (checklist) rows.push(slots(checklist, true));
  if (remaining) {
    const { checklist: residual, ...fields } = remaining;
    rows.push('Remaining ' + JSON.stringify(fields));
    if (residual) rows.push(slots(residual, false));
  }
  return rows;
}

function sourceRows(files) {
  const rows = [], lookup = [];
  for (const f of files) {
    if (f.lines && f.spans?.length === 0) lookup.push('#' + f.index + ' ' + f.lines + ' ' + JSON.stringify(f.path));
    else rows.push(displayFile(f));
  }
  if (lookup.length) rows.push('Lookup only (no lines delivered). #index line-count path', lookup.join('\n'));
  return rows;
}

// Section selection applies only to this role's immutable display. An
// accounts-only read must never suppress source on a later expansion.
function assignmentReader(packet, history) {
  const sections = {
    brief: () => brief(packet),
    source: () => sourceRows([...packet.files, ...packet.excerpts]),
    accounts: () => perTest(packet, accounts),
    checklist: () => perTest(packet, inventory),
  };
  const rendered = new Map();
  let delivered = false;
  return function read(section = undefined) {
    requireValue(section === undefined || typeof section === 'string', 'Expected a section name');
    const index = /^source:(0|[1-9]\d*)$/.exec(section);
    if (index) {
      const file = packet.files[Number(index[1])];
      requireValue(file, 'File index outside packet');
      const text = displayFile(file) + '\n';
      history.remember(file);
      return text;
    }
    const text = section === undefined ? Object.keys(sections).map(readSection).join('') : readSection(section);
    // Formatting a later section can fail. Cached text alone is not delivery.
    if (!delivered && (section === undefined || section === 'source')) {
      for (const row of [...packet.files, ...packet.excerpts]) history.remember(row);
      delivered = true;
    }
    return text;
  };

  function readSection(key) {
    requireValue(Object.hasOwn(sections, key), 'Expected brief, source, source:INDEX, accounts or checklist');
    if (!rendered.has(key)) {
      const rows = sections[key]();
      rendered.set(key, rows.length ? rows.join('\n') + '\n' : '');
    }
    return rendered.get(key);
  }
}

// Accept raw callback/IPC results as well as the compact host response.
// Never interpret filename matches as delivered source.
export function formatSource(result) {
  if (result?.ok === false) throw new Error(result.error);
  const files = Array.isArray(result) ? result : result.files;
  const namesOnly = typeof files[0] === 'string' || Array.isArray(files[0]);
  const paths = expandPaths(namesOnly ? files : result.paths ?? []);
  const lines = paths.map(path => JSON.stringify(path));
  if (!namesOnly) lines.push(...files.map(displayFile));
  return lines.length ? lines.join('\n') + '\n' : '(no matches)\n';
}

function targetQueries(packet) {
  const queries = [];
  if (packet.tests) {
    const unique = new Map();
    for (const test of packet.tests) {
      for (const q of targetQueries({ ...test, files: packet.files })) unique.set(JSON.stringify(q), q);
    }
    return [...unique.values()];
  }
  const delivered = new Set(packet.files.map(f => f.path));
  for (const [index, definitions] of packet.anchors ?? []) {
    const path = packet.connections[index][1];
    if (delivered.has(path)) continue;
    for (const [, start, end] of definitions) queries.push({ path, start, end });
  }
  return queries;
}

// Only the current reviewer's prior tool returns can supply context.
// Keep coordinates, never a shared source cache or a new grant of credit.
function displayHistory() {
  const shown = new Map();
  const full = path => shown.get(path) === 'full';
  function remember(file) {
    const { path, spans, start, end } = file;
    if (full(path)) return;
    const ranges = spans ?? (start === undefined ? null : [[start, end]]);
    if (!ranges || file.lines === 0 || (spans?.[0]?.[0] === 1 && spans[0][1] === file.lines)) {
      shown.set(path, 'full');
      return;
    }
    const added = ranges.map(([start, end]) => ({ path, start, end }));
    shown.set(path, mergeRanges([...(shown.get(path) ?? []), ...added]));
  }
  function missing({ path, text }) {
    const prior = shown.get(path);
    if (!prior?.length) return displayFile({ path, text });
    const lines = physicalSource(text);
    const parts = [JSON.stringify(path) + ' (additional lines)'];
    let first = 1;
    for (const { start, end } of prior) {
      if (first < start) parts.push(numbered(lines.slice(first - 1, start - 1), first, start - 1));
      first = end + 1;
    }
    if (first <= lines.length) parts.push(numbered(lines.slice(first - 1), first, lines.length));
    if (parts.length === 1) parts.push('(already returned, use source for a full reread)');
    return parts.join('\n');
  }
  return { remember, missing, full };
}

// A host binds both functions to just this request. The default transport
// uses the Node worker's private IPC channel, never the parent's stream.
export function createReviewer(request, lookup = undefined, validate = lookup?.validate ?? validateReply) {
  const packet = reviewerView(request);
  const requestId = packet.requestId;
  const history = displayHistory();
  const fetchSource = lookup ?? readSource;
  async function source(queries) {
    const result = await fetchSource(queries);
    const text = formatSource(result);
    for (const row of result.files ?? result) {
      if (typeof row?.text === 'string') history.remember(row);
    }
    return text;
  }
  async function validateDraft(draft, preview = false) {
    requireValue(draft?.requestId === requestId, 'Draft belongs to a different request');
    const result = await validate(draft, preview);
    if (result?.ok === false) throw new Error(result.error);
    requireValue(result === true || (result?.ok && result.requestId === requestId), 'Expected validation result');
    return preview ? result : true;
  }
  return {
    read: assignmentReader(packet, history),
    source,
    async expand(paths) {
      requireValue(Array.isArray(paths) && paths.length && paths.every(p => typeof p === 'string'),
        'Expand exact paths');
      const unique = [...new Set(paths)];
      const wanted = unique.filter(path => !history.full(path));
      const result = wanted.length ? await fetchSource(wanted) : [];
      if (result?.ok === false) throw new Error(result.error);
      const files = result.files ?? result;
      const byPath = new Map(files.map(f => [f.path, f]));
      const text = unique.map(path => history.full(path)
        ? JSON.stringify(path) + ' (already returned, use source for a full reread)'
        : history.missing(byPath.get(path))).join('\n') + '\n';
      files.forEach(history.remember);
      return text;
    },
    async targets() {
      requireValue(packet.phase !== 'assess', 'Only readers have connection targets');
      const queries = targetQueries(packet);
      return queries.length ? source(queries) : '(no additional indexed targets)\n';
    },
    validate: draft => validateDraft(draft),
    async inspect(draft) {
      const copy = structuredClone(draft);
      const result = await validateDraft(copy, true);
      // A custom validator may only acknowledge the draft, or return a
      // preview for stale selections. Keep the packet's omissions authoritative.
      const canonical = compileDraft(packet, copy);
      const remaining = previewTests(packet, canonical, (member, reply) => {
        if (!reply.facts) return readerGaps(member, reply);
        const gaps = unselected(member.lines, member.checklist.count, reply.facts);
        if (!gaps) return;
        const preview = packet.tests ? result.remaining?.tests?.find(t => t.focus === member.focus) : result.remaining;
        if (Array.isArray(preview?.candidates) && isDeepStrictEqual(preview.lines, gaps.lines) &&
          isDeepStrictEqual(preview.slots, gaps.slots)) gaps.candidates = preview.candidates;
        return gaps;
      });
      return remaining ? { ok: true, requestId, remaining } : { ok: true, requestId };
    },
  };
}
