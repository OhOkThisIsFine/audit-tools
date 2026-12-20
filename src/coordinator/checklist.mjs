import { nonempty, requireValue } from './evidence.mjs';

// Adjacent checks often repeat both the kind and the source line. Keep
// every slot explicit, including duplicate labels and one-sided additions.
const span = /^(.+) ([1-9]\d*):([1-9]\d*)-\2:([1-9]\d*)$/su;

export function compactChecklist(units) {
  const groups = [];
  let count = 0;
  for (const { kind, label } of units) {
    if (kind === 'line') continue;
    const match = (kind === 'expression' || kind === 'function') && span.exec(label);
    const key = match ? kind + '@' + match[2] : kind;
    const description = match ? match[1] + ' ' + match[3] + '-' + match[4] : label;
    if (groups.at(-1)?.[0] !== key) groups.push([key, []]);
    groups.at(-1)[1].push(count + ' ' + description);
    count++;
  }
  return { count, groups };
}

// Worker adapters can recover the original [slot, kind, label] tuples.
// A truncated or shifted group must never silently renumber later checks.
export function expandChecklist(checklist) {
  requireValue(Array.isArray(checklist?.groups), 'Expected checklist groups');
  const rows = [];
  for (const group of checklist.groups) {
    requireValue(Array.isArray(group) && group.length === 2 && nonempty(group[0]) &&
      Array.isArray(group[1]) && group[1].length, 'Invalid checklist group');
    const header = /^(expression|function|structure|module|interaction)(?:@([1-9]\d*))?$/.exec(group[0]);
    requireValue(header && (!header[2] || ['expression', 'function'].includes(header[1])), 'Invalid checklist header');
    const [, kind, line] = header;
    for (const item of group[1]) {
      const slot = rows.length;
      const prefix = slot + ' ';
      requireValue(typeof item === 'string' && item.startsWith(prefix), 'Expected checklist slot ' + slot);
      let label = item.slice(prefix.length);
      requireValue(nonempty(label), 'Missing checklist label');
      if (line) {
        const columns = /^(.+) ([1-9]\d*)-([1-9]\d*)$/su.exec(label);
        requireValue(columns, 'Missing checklist columns');
        label = columns[1] + ' ' + line + ':' + columns[2] + '-' + line + ':' + columns[3];
      }
      rows.push([slot, kind, label]);
    }
  }
  requireValue(rows.length === checklist.count, 'Incomplete checklist');
  return rows;
}
