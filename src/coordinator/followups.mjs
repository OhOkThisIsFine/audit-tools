import { job } from './assignments.mjs';
import { brief, caseGuide, nonempty, onlyFields, requireValue } from './evidence.mjs';

const members = lead => lead?.batch ?? (lead ? [lead] : []);

export function questions(reply, work, index, phase) {
  const entries = reply.leads ?? [];
  requireValue(Array.isArray(entries), 'Expected a list of leads');
  return entries.flatMap(lead => {
    const fields = ['cases', 'paths'];
    if (phase === 'assess') fields.push('read', 'check', 'reuse', 'group');
    if (work.lead?.batch) fields.push('forQuestion');
    if (work.alongside) fields.push('forSource');
    onlyFields(lead, fields);
    requireValue(Array.isArray(lead.cases) && lead.cases.length && lead.cases.every(nonempty),
      'Give cases as a list of independently decidable questions');
    const cases = lead.cases.map(q => q.trim());
    requireValue(new Set(cases).size === cases.length, 'Repeated case in one lead');
    const paths = lead.paths ?? [work.focus];
    requireValue(Array.isArray(paths) && paths.length && paths.every(p => index.has(p)),
      'A lead needs known source paths');
    const scope = [...new Set(paths)].sort();
    if (lead.forSource !== undefined) {
      requireValue(lead.forSource === true && lead.forQuestion === undefined && scope.includes(work.focus),
        'An independent source lead must include the focus file and have no parent question');
    }
    let parents = members(work.lead);
    if (lead.forQuestion !== undefined) {
      requireValue(Number.isSafeInteger(lead.forQuestion) && parents[lead.forQuestion],
        'Unknown parent question in batch');
      parents = [parents[lead.forQuestion]];
    }
    const ancestors = new Set(parents);
    for (const prior of ancestors) {
      for (const parent of prior.parents) ancestors.add(parent);
    }
    // Independent source questions still cannot repeat an assigned case.
    if (lead.forSource) parents = [];
    const { read, check, group, reuse } = lead;
    if (group !== undefined) requireValue(nonempty(group), 'Expected a shared investigation group label');
    // Group the investigation, never the question identity or verdict.
    const together = group !== undefined ? JSON.stringify([scope, group.trim()]) :
      read !== undefined && check !== undefined ? JSON.stringify([scope, read, check]) :
      cases.length > 1 ? JSON.stringify([scope, cases]) : undefined;
    return cases.map(question => {
      const key = JSON.stringify([question, scope]);
      for (const prior of ancestors) {
        requireValue(key !== prior.key, 'Repeated ancestor question. Leave the answer open for retry.');
      }
      return { key, question, paths: scope, origin: reply.requestId, parents, forQuestion: lead.forQuestion,
        forSource: lead.forSource, read, check, together, reuse };
    });
  });
}

// This runs during validation. Mutate only the proposal, never live parents.
export function pendingQuestions(work, proposed, result) {
  const pending = new Map();
  const repeats = [];
  for (const [i, q] of [...work.raised, ...proposed].entries()) {
    const { key, question, paths, origin, read, check } = q;
    const answered = new Set();
    const parents = q.parents.filter(p => {
      const prior = p.children.find(c => c.answer && c.key === key);
      if (prior) answered.add(prior);
      return !prior;
    });
    for (const prior of answered) repeats.push({ prior, origin });
    if (q.parents.length && !parents.length) continue;
    const answerFact = result.resolutions.get(i);
    if (!pending.has(key)) {
      pending.set(key, { key, question, paths, origins: [], parents: [], premises: [], answerFact });
    }
    const lead = pending.get(key);
    requireValue(lead.answerFact === answerFact, 'Resolve identical origins together or leave them open');
    if (answerFact === undefined) {
      requireValue(!parents.some(p => result.answers.has(p)), 'Resolve subquestions before answering the parent');
    }
    if (i >= work.raised.length) {
      requireValue(!lead.proposed || (!q.reuse && !lead.seed), 'Conflicting instructions for reused evidence');
      lead.proposed = true;
    }
    if (q.reuse) {
      const role = read === undefined ? 'check' : 'read';
      lead.seed = { role, index: q[role] };
    }
    if (q.together) {
      // Multiple paragraph pairs can raise one question. Keep all their
      // premises and investigate separately if their suggested groups differ.
      if (lead.together === undefined) lead.together = q.together;
      else if (lead.together !== q.together) lead.together = null;
    }
    lead.origins.push(origin);
    for (const parent of parents) if (!lead.parents.includes(parent)) lead.parents.push(parent);
    for (const item of result.support) {
      // Include findings as well as answers in the boundary between cases
      // and the source review. A prerequisite can affect ordinary coverage
      // only if the assessor explicitly links the relevant paragraphs.
      if (work.alongside && answerFact === undefined) {
        const index = work.caseParagraphs.read.indexOf(item.fact.read);
        if (index < 0) {
          if (!q.forSource && read === undefined && check === undefined) continue;
        } else if (q.forSource || (q.forQuestion !== undefined && q.forQuestion !== index)) continue;
      }
      const relevant = answerFact !== undefined ? answerFact === item.index :
        (read === undefined && check === undefined) || read === item.fact.read || check === item.fact.check;
      if (relevant && !lead.premises.includes(item)) lead.premises.push(item);
    }
  }
  // A prerequisite can only change decisions for parents waiting on it.
  // Check after deduplication because repeated origins may add more parents.
  if (work.lead?.batch || work.alongside) {
    for (const lead of pending.values()) {
      if (lead.answerFact !== undefined) continue;
      lead.premises = lead.premises.filter(({ fact }) => fact.answers === undefined &&
        (fact.resolves ?? []).every(i => work.raised[i].parents.every(p => lead.parents.includes(p))));
    }
  }
  return { pending: [...pending.values()], repeats };
}

// Only the assessor sees prior judgments and the result of any prerequisite.
function history(lead) {
  return {
    premises: lead.premises.map(({ fact }) => fact.finding
      ? { conclusion: fact.conclusion, finding: fact.finding } : { conclusion: fact.conclusion }),
    children: lead.children.map(child => ({ question: child.question, conclusion: child.conclusion })),
  };
}

/** @returns {Partial<ReturnType<typeof history>> & { batch?: (ReturnType<typeof history> & {question: string})[] }} */
export function comparison(lead) {
  if (lead.batch) return { batch: lead.batch.map(q => ({ question: q.question, ...history(q) })) };
  return history(lead);
}

// Keys live for one decision, before any work can be reserved. Existing
// groups start with a path array. A conflict (null) or a seed inside a
// suggested group keeps that case separate from the rest of the group.
function investigationKey(lead, parents, paths = lead.paths) {
  if (lead.together === null) return lead;
  if (lead.together !== undefined) return lead.seed ? lead : lead.together;
  const waiting = lead.parents.map(parent => parents.indexOf(parent)).sort((a, b) => a - b);
  return JSON.stringify([lead.seed?.role ?? 'fresh', paths, waiting, lead.premises.map(p => p.index)]);
}

function questionText(items) {
  return items.length === 1 ? items[0].question : items.map((q, i) => i + '. ' + q.question).join('\n');
}

export function caseScope(items, paths) {
  const scope = { assigned: paths, cases: items.map(q => q.question) };
  if (items.some(q => q.paths.length !== paths.length)) scope.casePaths = items.map(q => q.paths);
  return scope;
}

// Compare only the fields that vary with the cases. Count the repeated
// instructions and shared file bodies, ignoring savings on headings,
// numbering, the catalog and the rest of the request.
function caseBytes({ items, paths }) {
  const scope = caseScope(items, paths);
  return Buffer.byteLength(brief) + Buffer.byteLength(caseGuide(Boolean(scope.casePaths))) +
    Buffer.byteLength(JSON.stringify({ question: questionText(items), ...scope }));
}

// Each call concerns one originating assessment. Pair whole first attempts
// only within one sealed account and premise set. Never extend a union
// transitively through another match.
function pairSeeds(batches, pending, files) {
  const order = new Map(pending.map((q, i) => [q, i]));
  const peers = new Map(), sizes = new Map(), costs = new Map(), choices = [];
  function cost(batch) {
    if (!costs.has(batch)) costs.set(batch, caseBytes(batch));
    return costs.get(batch);
  }
  function combine(first, second) {
    const paths = [...new Set([...first.paths, ...second.paths])].sort();
    const items = [...first.items, ...second.items].sort((a, b) => order.get(a) - order.get(b));
    return { items, paths };
  }
  for (const batch of batches) {
    const [lead] = batch.items;
    if (!lead.seed || lead.parents.length || lead.together !== undefined) continue;
    const key = investigationKey(lead, [], []);
    if (!peers.has(key)) peers.set(key, []);
    for (const first of peers.get(key)) {
      const shared = first.paths.filter(path => batch.paths.includes(path));
      if (!shared.length) continue;
      let saved = cost(first) + cost(batch) - caseBytes(combine(first, batch));
      for (const path of shared) {
        if (!sizes.has(path)) sizes.set(path, Buffer.byteLength(files.get(path).text));
        saved += sizes.get(path);
      }
      if (saved > 0) choices.push({ first, second: batch, saved });
    }
    peers.get(key).push(batch);
  }
  const replacements = new Map();
  for (const { first, second } of choices.sort((a, b) => b.saved - a.saved)) {
    if (replacements.has(first) || replacements.has(second)) continue;
    const pair = combine(first, second);
    replacements.set(first, pair);
    replacements.set(second, pair);
  }
  return new Set([...batches].map(batch => replacements.get(batch) ?? batch));
}

// Resolve exact and contained scopes first, preserving the original grouping
// for journals that predate pairing partially overlapping scopes.
function investigations(pending, parents, nestedSeeds, files) {
  const exact = new Map(), peers = new Map(), order = new Map();
  for (const lead of pending) {
    if (lead.answerFact !== undefined) continue;
    const key = investigationKey(lead, parents);
    if (!exact.has(key)) {
      const group = { paths: lead.paths, items: [] };
      exact.set(key, group);
      if (nestedSeeds && lead.seed && lead.together === undefined) {
        const context = investigationKey(lead, parents, []);
        if (!peers.has(context)) peers.set(context, []);
        peers.get(context).push(group);
      }
    }
    order.set(lead, exact.get(key));
  }

  const hosts = new Map();
  const contains = (a, b) => a.paths.length > b.paths.length && b.paths.every(path => a.paths.includes(path));
  for (const groups of peers.values()) {
    const maximal = groups.filter(g => !groups.some(other => contains(other, g)))
      .sort((a, b) => a.paths.length - b.paths.length);
    for (const group of groups) {
      const host = maximal.find(candidate => contains(candidate, group));
      if (host) hosts.set(group, host);
    }
  }
  // Preserve the original case and queue order even if the host came last.
  const batches = new Set();
  for (const [lead, group] of order) {
    const batch = hosts.get(group) ?? group;
    batch.items.push(lead);
    batches.add(batch);
  }
  return files && batches.size > 1 ? pairSeeds(batches, pending, files) : batches;
}

export function followups(queue, parked, revoke, nestedSeeds, files) {
  const leads = [];

  function schedule(items, destination, original = undefined, paths = items[0].paths) {
    const lead = items.length === 1 ? items[0] : {
      ...items[0], paths, batch: items, question: questionText(items),
    };
    const next = job(lead.focus, [], lead.paths, lead.last, lead);
    for (const item of items) {
      for (const child of item.children) {
        for (const path of child.paths) {
          next.sources.read.add(path);
          next.sources.check.add(path);
        }
      }
    }
    // Only the first attempt can reuse a calculation. A retry or new
    // prerequisite calls for fresh work. Keep seeded evidence private.
    if (original && lead.seed) {
      const { role } = lead.seed;
      // Each seed was validated as a distinct, unpaired paragraph. Preserve
      // its original index on the case and map the assessment in case order.
      next.readings[role] = items.map(item => original.readings[role][item.seed.index]);
      next.caseParagraphs[role] = items.map((_, i) => i);
      next.receipts[role] = original.receipts[role];
      for (const paragraph of next.readings[role]) {
        for (const ref of paragraph.refs) next.sources[role].add(ref.path);
      }
    }
    destination.push(next);
  }

  function apply(work, decision, result, { pending, repeats }) {
    const { requestId, focus } = decision;
    const parents = members(work.lead);
    for (const { prior, origin } of repeats) prior.origins.push(origin);
    for (const lead of pending) {
      Object.assign(lead, { focus, initial: requestId, last: requestId, children: [], answer: '' });
      leads.push(lead);
      for (const parent of lead.parents) parent.children.push(lead);
      if (lead.answerFact !== undefined) {
        const { conclusion } = result.support[lead.answerFact].fact;
        Object.assign(lead, { answer: requestId, conclusion, impact: 'holds' });
      }
    }
    for (const { items, paths } of investigations(pending, parents, nestedSeeds, files)) {
      schedule(items, queue, work, paths);
    }

    for (const lead of parents) {
      lead.last = requestId;
      const answer = result.answers.get(lead);
      if (!answer) {
        if (lead.children.every(c => c.answer)) schedule([lead], parked);
        continue;
      }
      Object.assign(lead, { answer: requestId, ...answer });
      const siblings = leads.filter(other => other.initial === lead.initial);
      const changed = answer.impact === 'holds' ? [] : answer.impact.reopen.map(i => lead.premises[i]);
      // A local answer depends on its resolving fact, even if that fact
      // credited no units. Reopen it before testing the sibling barrier.
      for (const sibling of siblings) {
        if (sibling.answer !== lead.initial || !changed.some(item => item.index === sibling.answerFact)) continue;
        Object.assign(sibling, { last: requestId, answer: '', answerFact: undefined,
          conclusion: undefined, impact: undefined });
        schedule([sibling], queue);
      }
      revoke(lead, siblings, requestId, changed);
      for (const parent of lead.parents) {
        if (parent.children.every(child => child.answer)) schedule([parent], queue);
      }
    }
  }

  function progress() {
    let answered = 0;
    for (const lead of leads) if (lead.answer) answered++;
    return { answered, open: leads.length - answered };
  }

  function report() {
    return leads.map(({ focus, question, paths, origins, initial, premises, children, answer, answerFact, impact, seed }) => ({
      focus, question, paths, origins, decision: initial, answer,
      premises: premises.map(item => item.index), children: children.map(child => child.answer),
      ...(seed ? { reused: seed } : {}),
      ...(answer ? { answerFact, impact } : {}),
    }));
  }

  const provisional = id => leads.some(q => q.initial === id && !q.answer);
  return { apply, progress, report, provisional };
}
