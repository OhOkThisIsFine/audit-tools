import { calculation, demonstratedLines, literalOutcome, nonempty, onlyFields, ranges, requireValue } from './evidence.mjs';
import { mergeRanges } from './selection.mjs';

export const repeatGuide = 'For an extra paragraph, compare previous before opening a lead. Each match names a paragraph and settled [fact index, conclusion] pairs. Shared lines alone prove nothing. Only if the entire observation repeats the same demonstrated inputs, behavior and consequences, account for it with top-level repeats:[{match:0,facts:[0],reason:"same case => same effect"}] instead of a fact or lead. Index matches from zero. Cite all supporting fact indexes from that match. Check source and counterevidence. Keep new cases, disagreements and uncertainty separate. Repeats never answer questions or earn credit.';

function coversLines(refs, facts) {
  const shared = mergeRanges(facts.flatMap(f => f.spans));
  return refs.every(r => shared.some(s => s.path === r.path && s.start <= r.start && r.end <= s.end));
}

// Two unrelated single-file observations cannot establish a cross-file
// effect. Require one prior paragraph spanning the entire observation,
// with each cited line independently corroborated in its cross-file pairs.
function covers(refs, facts) {
  if (!refs.some(r => r.path !== refs[0].path)) return coversLines(refs, facts);
  const paired = facts.filter(f => f.spans.some(s => s.path !== f.spans[0].path));
  for (const role of ['read', 'check']) {
    const groups = new Map();
    for (const f of paired) {
      if (!groups.has(f[role])) groups.set(f[role], []);
      groups.get(f[role]).push(f);
    }
    for (const group of groups.values()) if (coversLines(refs, group)) return true;
  }
  return false;
}

function sameResult(a, b) {
  return b && a.input === b.input && a.value === b.value;
}

// Index paired proof, never a summary of what the coordinator thinks is true.
// A repeat can account for a side observation only. It cannot become evidence.
export function settledEvidence(sourceLines, live) {
  const byPath = new Map();
  const matches = new WeakMap();

  function remember(work, decision, support) {
    const facts = [];
    const paths = new Set();
    for (const entry of support) {
      const common = demonstratedLines(entry, work.readings, sourceLines);
      if (!common) continue;
      const spans = [];
      for (const [path, lines] of common) {
        for (const [start, end] of ranges([...lines].sort((a, b) => a - b))) spans.push({ path, start, end });
      }
      const { fact, index, ids } = entry;
      const outcomes = [work.readings.read[fact.read].prose, work.readings.check[fact.check].prose,
        fact.conclusion].map(literalOutcome).filter(Boolean);
      if (outcomes.some(o => !sameResult(o, outcomes[0]))) continue;
      for (const path of common.keys()) paths.add(path);
      facts.push({ index, ids, spans, read: fact.read, check: fact.check, outcome: outcomes[0], conclusion: fact.conclusion });
    }
    const prior = { decision: decision.requestId, sources: Object.values(decision.sources), facts };
    for (const path of paths) {
      if (!byPath.has(path)) byPath.set(path, []);
      byPath.get(path).push(prior);
    }
  }

  // Freeze the choices when the second reading arrives. The identity and
  // bytes of an outstanding request must survive unrelated submissions.
  function seal(work) {
    if (!work.parent || work.alongside || work.reconsider.length) return;
    const available = [];
    const receipts = new Set(Object.values(work.receipts));
    for (const role of ['read', 'check']) {
      const assigned = new Set(work.caseParagraphs[role]);
      for (const [index, part] of work.readings[role].entries()) {
        if (assigned.has(index) || part.open) continue;
        const { refs } = part;
        const outcome = literalOutcome(part.prose);
        for (const prior of byPath.get(refs[0].path) ?? []) {
          if (prior.sources.some(id => receipts.has(id))) continue;
          const facts = prior.facts.filter(f => {
            if (!live(prior.decision, f)) return false;
            // Literal cases must match directly. The assessor still has to
            // compare the full meaning of free-form claims against source.
            if (outcome && !sameResult(outcome, f.outcome)) return false;
            // No extra source scope. Each fact must share actual lines.
            return f.spans.every(s => refs.some(r => r.path === s.path)) &&
              f.spans.some(s => refs.some(r => r.path === s.path && r.start <= s.end && r.end >= s.start));
          });
          if (covers(refs, facts)) available.push({ role, index, decision: prior.decision, facts, refs });
        }
      }
    }
    if (available.length) matches.set(work, available);
  }

  function previous(work) {
    return matches.get(work)?.map(({ role, index, facts }) =>
      ({ [role]: index, facts: facts.map(f => [f.index, f.conclusion]) }));
  }

  function account(work, items) {
    requireValue(Array.isArray(items) && items.length, 'Expected a list of repeats');
    return items.map(item => {
      onlyFields(item, ['match', 'facts', 'reason']);
      const { match, facts, reason } = item;
      const prior = Number.isSafeInteger(match) && matches.get(work)?.[match];
      requireValue(prior, 'Unknown repeat match');
      requireValue(nonempty(reason) && calculation(reason), 'Explain the repeated case => effect');
      requireValue(Array.isArray(facts) && facts.length && new Set(facts).size === facts.length,
        'Select distinct previous facts');
      const selected = facts.map(i => {
        const f = prior.facts.find(candidate => candidate.index === i);
        requireValue(f && live(prior.decision, f), 'Unknown or withdrawn previous fact');
        return f;
      });
      requireValue(covers(prior.refs, selected), 'Previous pairs must cover every cited line. Cross-file proof needs a shared paragraph.');
      const outcomes = selected.map(f => f.outcome).filter(Boolean);
      const stated = literalOutcome(reason);
      requireValue((!stated || outcomes.some(o => sameResult(stated, o))) &&
        outcomes.every(o => outcomes.every(p => o.input !== p.input || o.value === p.value)),
        'Conflicting repeat results. Open a deciding question.');
      return { [prior.role]: prior.index, decision: prior.decision, facts, reason };
    });
  }

  return { remember, seal, previous, account };
}
