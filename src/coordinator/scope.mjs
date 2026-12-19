import { boundaries } from './boundaries.mjs';
import { requireValue } from './evidence.mjs';

// A name can change review order. Only an operator can narrow the scope.
const retiredName = /^(?:archives?|archived|deprecated|legacy|obsolete|retired)$/i;

export function previewScope(item, settings = {}) {
  const { report: scopePlan } = planScope(item.files, settings, boundaries(item.files));
  const count = scopePlan.candidates.filter(c => !c.declared && c.disposition === 'retired').length;
  const label = count === 1 ? '1 potentially retired file' : count + ' potentially retired files';
  return {
    snapshot: item.digest, commit: item.commit, excluded: item.excluded, scopePlan,
    ...(count ? { scopeQuestion: 'Should I review the ' + label +
      ' for coverage, or exclude paths you confirm are retired to save time with a narrower audit?' } : {}),
  };
}

export function planScope(files, settings = {}, connections = []) {
  const { activeOnly = false, retiredPaths = [] } = settings;
  requireValue(typeof activeOnly === 'boolean', 'Expected boolean activeOnly');
  requireValue(Array.isArray(retiredPaths) && (!activeOnly || retiredPaths.length),
    'activeOnly requires explicit retiredPaths');
  const declared = new Map();
  for (const prefix of retiredPaths) {
    requireValue(typeof prefix === 'string' && prefix.trim(), 'Expected a retiredPaths file or directory');
    const directory = prefix.endsWith('/') ? prefix : prefix + '/';
    const matches = files.filter(f => f.path === prefix || f.path.startsWith(directory));
    requireValue(matches.length, 'Unknown retiredPaths file or directory: ' + prefix);
    for (const file of matches) declared.set(file.path, prefix);
  }

  const candidates = new Map();
  for (const { path } of files) {
    const component = path.split('/').find(name => retiredName.test(name));
    if (declared.has(path) || component) {
      candidates.set(path, declared.has(path) ? 'Declared under ' + declared.get(path) : 'Path component ' + component);
    }
  }

  // Follow directed uses from every retained root, including through cycles.
  // Keep a witness for each promotion so the operator can see why it happened.
  const uses = new Map(), witnesses = new Set();
  for (const edge of connections) {
    if (!uses.has(edge.from)) uses.set(edge.from, []);
    uses.get(edge.from).push(edge);
  }
  function reachableOutside(group) {
    const reached = new Set(files.map(f => f.path).filter(path => !group.has(path)));
    for (const path of reached) {
      for (const edge of uses.get(path) ?? []) {
        if (reached.has(edge.to)) continue;
        reached.add(edge.to);
        witnesses.add(edge);
      }
    }
    return reached;
  }

  const priority = reachableOutside(candidates);
  // A name-only candidate still gets reviewed and needs its own dependencies.
  const retained = activeOnly ? reachableOutside(declared) : null;
  requireValue(!retained || retained.size, 'activeOnly would skip every file');
  const active = [], retired = [], skipped = [], rows = [];
  for (const file of files) {
    const path = file.path;
    const selected = priority.has(path) ? active : retained && !retained.has(path) ? skipped : retired;
    selected.push(file);
    if (candidates.has(path)) {
      rows.push({ path, declared: declared.has(path), reason: candidates.get(path),
        disposition: selected === active ? 'active' : selected === skipped ? 'skipped' : 'retired' });
    }
  }
  const crossings = connections.filter(edge => witnesses.has(edge) ||
    candidates.has(edge.from) !== candidates.has(edge.to) || declared.has(edge.from) !== declared.has(edge.to));
  return {
    active, retired, skipped,
    report: {
      activeOnly, limited: skipped.length > 0, activeCount: active.length, retiredCount: retired.length,
      skipped: skipped.map(f => f.path), candidates: rows, crossings,
      caveat: 'Path names and detected references cannot establish safe deletion. Check dynamic and external uses.',
    },
  };
}
