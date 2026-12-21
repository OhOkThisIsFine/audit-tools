import { citations, nonempty, onlyFields, requireValue } from './evidence.mjs';

export function compileGuide(phase) {
  return phase === 'assess'
    ? 'Optional rows replace facts. Each is [read,check,"conclusion",lines?,slots?,details?]. Use sorted disjoint lists of indexes or inclusive pairs like [1,[3,5]]. Use [] to skip. Details can be a finding string or {finding?,answers?,impact?,resolves?}. Keep leads.'
    : 'Optional rows replace text. Each is ["prose",[file,first,last?],...]. Put citations only in these tuples. Use the file index or exact path and inclusive line numbers. Keep all other fields.';
}

function citation(files, tuple) {
  requireValue(Array.isArray(tuple) && (tuple.length === 2 || tuple.length === 3),
    'Expected [file,first] or [file,first,last]');
  const [file, first] = tuple;
  const last = tuple.length === 2 ? first : tuple[2];
  let path = file;
  if (Number.isSafeInteger(file)) {
    requireValue(file >= 0 && files?.[file]?.index === file, 'Unknown file index ' + file);
    path = files[file].path;
  }
  requireValue(nonempty(path), 'Expected a file index or exact path');
  requireValue(Number.isSafeInteger(first) && Number.isSafeInteger(last) &&
    first >= 0 && first <= last && (first > 0 || last === 0), 'Invalid citation range');
  const raw = '[' + path + ':' + first + (first === last ? '' : '-' + last) + ']';
  // A filename can contain brackets. It must round-trip as one exact citation.
  const [parsed] = citations(raw);
  requireValue(parsed?.raw === raw && parsed.path === path, 'Cannot cite this path exactly');
  return raw;
}

function paragraph(files, row) {
  requireValue(Array.isArray(row) && nonempty(row[0]), 'Expected [prose,...citations]');
  const prose = row[0].trim();
  requireValue(!/\r?\n[ \t]*\r?\n/.test(prose) && citations(prose).next().done,
    'Use one paragraph per row and put citations only in tuples');
  requireValue(row.length > 1 || prose.startsWith('Open:'), 'Expected a citation tuple');
  const parts = [prose];
  for (let i = 1; i < row.length; i++) parts.push(citation(files, row[i]));
  return parts.join(' ');
}

// A flat list names individual items. Coalesce only explicitly adjacent
// selections and never enumerate a range, even on a malformed draft.
function selections(values, minimum, label) {
  requireValue(Array.isArray(values), 'Expected a list of ' + label);
  const spans = [];
  for (const value of values) {
    const pair = Array.isArray(value) ? value : [value, value];
    const [first, last] = pair;
    const previous = spans.at(-1);
    requireValue(pair.length === 2 && Number.isSafeInteger(first) && Number.isSafeInteger(last) &&
      first >= minimum && first <= last && (!previous || first > previous[1]),
      'Expected sorted, disjoint ' + label + ' as indexes or inclusive pairs');
    if (previous && first === previous[1] + 1) previous[1] = last;
    else spans.push([first, last]);
  }
  return spans;
}

function fact(row) {
  requireValue(Array.isArray(row) && row.length >= 3 && row.length <= 6,
    'Expected [read,check,conclusion,lines?,slots?,details?]');
  const [read, check, conclusion, lines, slots, details] = row;
  requireValue(Number.isSafeInteger(read) && read >= 0 && Number.isSafeInteger(check) && check >= 0 &&
    nonempty(conclusion), 'Expected two paragraph indexes and a conclusion');
  const result = { read, check, conclusion };
  if (row.length >= 4) result.lines = selections(lines, 1, 'lines');
  if (row.length >= 5) result.slots = selections(slots, 0, 'slots');
  if (row.length === 6) {
    const fields = typeof details === 'string' ? { finding: details } : details;
    onlyFields(fields, ['finding', 'answers', 'impact', 'resolves']);
    if (Object.hasOwn(fields, 'finding')) requireValue(nonempty(fields.finding), 'Expected a finding');
    Object.assign(result, fields);
  }
  return result;
}

// Translate representation only. Delivery, evidence, case mappings, credit
// and usage still pass through the ordinary validators after compilation.
export function compileReply(packet, reply) {
  if (!reply || !Object.hasOwn(reply, 'rows')) return reply;
  const { rows, ...rest } = reply;
  requireValue(!Array.isArray(reply) && Array.isArray(rows), 'Expected a list of reply rows');
  requireValue(!['text', 'facts', 'ask', 'need', 'error'].some(field => Object.hasOwn(reply, field)),
    'Cannot mix rows with text, facts, ask, need or error');
  requireValue(['read', 'check', 'assess'].includes(packet.phase) && packet.requestId === reply.requestId,
    'Expected the matching review packet');
  const assessing = packet.phase === 'assess';
  requireValue(assessing || rows.length, 'Expected at least one reader row');
  const compiled = [];
  for (const [i, row] of rows.entries()) {
    try { compiled.push(assessing ? fact(row) : paragraph(packet.files, row)); }
    catch (error) { throw new Error('Row ' + i + ' — ' + error.message); }
  }
  return assessing ? { ...rest, facts: compiled } : { ...rest, text: compiled.join('\n\n') };
}
