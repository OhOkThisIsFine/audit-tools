import { job } from './assignments.mjs';
import { nonempty, onlyFields, requireValue } from './evidence.mjs';

export function questions(reply, work, index) {
  const entries = reply.leads ?? [];
  requireValue(Array.isArray(entries), 'Expected a list of leads');
  return entries.map(lead => {
    onlyFields(lead, work.phase === 'assess' ? ['question', 'paths', 'read', 'check'] : ['question', 'paths']);
    requireValue(nonempty(lead.question), 'A lead needs a question');
    const paths = lead.paths ?? [work.focus];
    requireValue(Array.isArray(paths) && paths.length && paths.every(p => index.has(p)),
      'A lead needs known source paths');
    const question = lead.question.trim();
    const scope = [...new Set(paths)].sort();
    const key = JSON.stringify([question, scope]);
    for (let prior = work.lead; prior; prior = prior.parent) {
      requireValue(key !== prior.key, 'Repeated ancestor question. Leave the answer open for retry.');
    }
    return { key, question, paths: scope, origin: reply.requestId, read: lead.read, check: lead.check };
  });
}

// Only the assessor sees prior judgments and the result of any prerequisite.
// Reader prompts contain the neutral question and source, never a verdict.
export function comparison(lead) {
  return {
    premises: lead.premises.map(({ fact }) => fact.finding
      ? { conclusion: fact.conclusion, finding: fact.finding } : { conclusion: fact.conclusion }),
    children: lead.children.map(child => ({ question: child.question, conclusion: child.conclusion })),
  };
}

export function followups(queue, parked, revoke) {
  const leads = [];
  function schedule(lead, destination) {
    const next = job(lead.focus, [], lead.paths, lead.last, lead);
    for (const child of lead.children) {
      for (const path of child.paths) {
        next.sources.read.add(path);
        next.sources.check.add(path);
      }
    }
    destination.push(next);
  }

  function apply(work, decision, result, raised) {
    const { requestId, focus } = decision;
    // Deduplicate only within an originating decision. A later caller or a
    // changed premise needs its own comparison, even with identical wording.
    const pending = new Map();
    for (const { key, question, paths, origin, read, check } of raised) {
      if (!pending.has(key)) {
        const lead = { key, focus, question, paths, origins: [], premises: [], parent: work.lead,
          initial: requestId, last: requestId, children: [], answer: '' };
        pending.set(key, lead);
        leads.push(lead);
        if (work.lead) work.lead.children.push(lead);
        schedule(lead, queue);
      }
      const lead = pending.get(key);
      lead.origins.push(origin);
      for (const item of result.support) {
        // A reader question without a paragraph index can affect any claim.
        if ((read === undefined && check === undefined) || read === item.fact.read || check === item.fact.check) {
          if (!lead.premises.includes(item)) lead.premises.push(item);
        }
      }
    }

    const lead = work.lead;
    if (!lead) return;
    lead.last = requestId;
    if (!result.answer) {
      // Wait on prerequisites. A stalled question without any new evidence
      // stays parked until an explicit retry instead of looping forever.
      if (!pending.size) schedule(lead, parked);
      return;
    }
    const { conclusion, impact } = result.answer;
    Object.assign(lead, { answer: requestId, conclusion, impact });
    const siblings = leads.filter(other => other.initial === lead.initial);
    revoke(lead, siblings, requestId);
    if (lead.parent && lead.parent.children.every(child => child.answer)) schedule(lead.parent, queue);
  }

  function report() {
    return leads.map(({ focus, question, paths, origins, initial, premises, children, answer, impact }) => ({
      focus, question, paths, origins, decision: initial, answer,
      premises: premises.map(item => item.index), children: children.map(child => child.answer),
      ...(answer ? { impact } : {}),
    }));
  }

  return { apply, report };
}
