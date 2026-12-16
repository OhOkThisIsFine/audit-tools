import { inventory } from './inventory.mjs';
import { assessment, brief, links, nonempty, onlyFields, paragraphs, ranges, requireValue, sharedEvidence } from './evidence.mjs';
import { additions, identify, reconcile, supplement, validateStructure, validateUnits } from './structure.mjs';

// One work item has two private readings and a subsequent comparison.
// A reading never receives the other reader's choice of additional sources.
function job(focus, units, paths = [focus], question = '', parent = '') {
  return {
    focus, units, paths, question, parent, phase: 'read', issued: false,
    sources: { read: new Set(paths), check: new Set(paths) },
    receipts: {}, excerpts: [], structures: {},
    readings: { read: [], check: [] },
  };
}

// Clip only when an earlier pass has already considered the whole file.
// Preserve line terminators and original coordinates. Either reader may
// independently ask to expand an excerpt back to its complete context.
function residual(file, units, parent) {
  const work = job(file.path, units, [file.path], '', parent);
  if (units.some(u => u.kind === 'module' || u.kind === 'structure')) return work;
  const lines = file.text.match(/[^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$)/g);
  const spans = [];
  for (const { start, end } of [...units].sort((a, b) => a.start - b.start)) {
    const last = spans.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
  }
  work.excerpts = spans.map(({ start, end }) => ({
    path: file.path, start, end, text: lines.slice(start - 1, end).join(''),
  }));
  work.sources.read.clear();
  work.sources.check.clear();
  return work;
}

function targets(units) {
  return {
    lines: ranges(units.filter(u => u.kind === 'line').map(u => u.start)),
    units: units.filter(u => u.kind !== 'line').map(u => [u.id, u.kind, u.label]),
  };
}

export async function review(snapshot, legacy = false) {
  const { files, task, settings, excluded = [] } = snapshot;
  const { units, gaps, syntax } = await inventory(files, { legacy });
  const syntaxByPath = new Map(syntax.map(row => [row.path, row]));
  const scope = legacy ? '' : '\nAudit only. Report behavior and evidence. Do not propose or apply repairs.';
  const index = new Map(files.map(f => [f.path, f]));
  const grouped = new Map(files.map(f => [f.path, []]));
  const counts = new Map(files.map(f => [f.path, 0]));
  for (const unit of units) {
    grouped.get(unit.path).push(unit);
    if (unit.kind === 'line') counts.set(unit.path, unit.start);
  }
  const queue = files.map(f => job(f.path, grouped.get(f.path)));
  const leads = new Map(), credited = new Map();
  const findings = [], decisions = [], parked = [];
  const limits = gaps.concat(excluded.map(e => e.path + ': ' + e.reason));

  function canSupplement(current) {
    return !legacy && counts.get(current.focus) > 0 && current.units.some(u => u.kind === 'module');
  }

  function request() {
    const current = queue[0];
    if (!current) return null;
    const { focus, phase, question, readings, sources } = current;
    const comparing = phase === 'assess';
    const manual = current.units.some(u => u.kind === 'structure');
    const paths = comparing ? new Set([...sources.read, ...sources.check]) : sources[phase];
    const packet = {
      phase, task, settings, focus, question, files: [...paths].map(p => index.get(p)),
      excerpts: paths.has(focus) ? [] : current.excerpts,
    };
    if (comparing) {
      return {
        ...packet, instructions: assessment + scope + (manual ? '\n' + reconcile : ''), ...targets(current.units),
        ...(Object.keys(current.structures).length ? { structures: current.structures } : {}),
        read: readings.read.map(p => p.body), check: readings.check.map(p => p.body),
      };
    }
    const perspective = phase === 'read' ? 'Start from what the source does.' :
      'Independently predict what users and callers need, then calculate the actual outcome.';
    const syntaxInfo = syntaxByPath.get(focus);
    const guidance = manual ? identify : canSupplement(current) ? supplement : '';
    return {
      ...packet, instructions: brief + '\n' + perspective + scope + (guidance ? '\n' + guidance : ''),
      ...(manual ? { structureRequired: true, grammar: syntaxInfo.grammar,
        diagnosticCount: syntaxInfo.diagnostics.length } : {}),
      available: [...index.keys()].filter(p => !paths.has(p)),
      ...(current.parent && current.units.length ? { remaining: targets(current.units) } : {}),
    };
  }

  function normalizeLead(lead, focus) {
    onlyFields(lead, ['question', 'paths', 'read', 'check']);
    requireValue(nonempty(lead?.question), 'A lead needs a question');
    const paths = lead.paths ?? [focus];
    requireValue(Array.isArray(paths) && paths.length && paths.every(p => index.has(p)),
      'A lead needs known source paths');
    const question = lead.question.trim();
    const scope = [...new Set(paths)].sort();
    return { key: JSON.stringify([focus, question, scope]), question, paths: scope };
  }

  // Validate the entire turn without modifying state. Journal before applying.
  function prepare(reply) {
    const current = queue[0];
    const { phase, focus, readings, sources } = current;
    const { requestId } = reply;
    if (reply.need !== undefined) {
      onlyFields(reply, ['requestId', 'need', 'usage']);
      requireValue(phase !== 'assess' && Array.isArray(reply.need) && reply.need.length &&
        reply.need.every(p => index.has(p) && !sources[phase].has(p)), 'Request only new source paths');
      return () => reply.need.forEach(p => sources[phase].add(p));
    }
    const structure = current.units.find(u => u.kind === 'structure');
    const fields = phase === 'assess' ? ['facts'] : ['text'];
    if (phase !== 'assess') {
      if (structure) fields.push('structure');
      else if (canSupplement(current)) fields.push('extraUnits');
    }
    onlyFields(reply, ['requestId', 'leads', 'usage', ...fields]);
    const requested = reply.leads === undefined ? [] : reply.leads;
    requireValue(Array.isArray(requested), 'Expected a list of leads');
    const questions = requested.map(lead => normalizeLead(lead, focus));
    function enqueue() {
      for (const { key, question, paths } of questions) {
        if (!leads.has(key)) {
          const next = job(focus, [], paths, question, requestId);
          queue.push(next);
          leads.set(key, { focus, question, paths, origins: [], work: next, answer: '' });
        }
        leads.get(key).origins.push(requestId);
      }
    }
    if (phase !== 'assess') {
      const parts = paragraphs(reply.text, sources[phase], counts, current.excerpts);
      if (structure) validateStructure(reply.structure, counts.get(focus));
      if (reply.extraUnits !== undefined) validateUnits(reply.extraUnits, counts.get(focus));
      return () => {
        readings[phase] = parts;
        current.receipts[phase] = requestId;
        if (structure) current.structures[phase] = reply.structure;
        if (reply.extraUnits?.length) current.structures[phase] = { units: reply.extraUnits };
        if (phase === 'check' && Object.keys(current.structures).length) {
          const all = grouped.get(focus);
          const extra = additions(focus, Object.values(current.structures), all, units.length);
          for (const unit of extra) {
            units.push(unit);
            all.push(unit);
            if (current.units !== all) current.units.push(unit);
          }
        }
        current.phase = phase === 'read' ? 'check' : 'assess';
        enqueue();
      };
    }

    const result = links(reply, current, readings);
    if (structure && result.credited.has(structure.id)) {
      const { read, check } = current.structures;
      requireValue(read.kind === check.kind && read.kind !== 'unknown',
        'Cannot credit unknown or conflicting source structure');
      requireValue(read.kind !== 'passive' || !grouped.get(focus).some(u => u.kind === 'function'),
        'Cannot credit passive text with an inventoried function');
    }
    return () => {
      queue.shift();
      enqueue();
      for (const id of result.credited) credited.set(id, requestId);
      findings.push(...result.findings);
      decisions.push({ requestId, focus, question: current.question, parent: current.parent,
        sources: current.receipts, facts: reply.facts,
        ...(Object.keys(current.structures).length ? { structures: current.structures } : {}) });
      if (result.answered) {
        for (const lead of leads.values()) if (lead.work === current) lead.answer = requestId;
      } else if (current.question) {
        const retry = job(focus, [], current.paths, current.question, requestId);
        for (const lead of leads.values()) if (lead.work === current) lead.work = retry;
        parked.push(retry);
      }
      // New information justifies another pass. Never spin on an unchanged
      // residual. A stalled or inaccessible unit remains in the denominator.
      const rest = current.units.filter(u => !result.credited.has(u.id));
      if (rest.length) {
        // If two readers already need this source for an open question,
        // let them cover the residual too. Never change an issued packet.
        const fresh = queue.find(work => work.question && work.focus === focus &&
          work.paths.includes(focus) && !work.units.length && !work.issued);
        if (fresh) fresh.units = rest;
        else {
          const destination = current.parent && rest.length === current.units.length ? parked : queue;
          destination.push(residual(index.get(focus), rest, requestId));
        }
      }
    };
  }

  function report() {
    const coverage = {};
    const missing = [];
    for (const unit of units) {
      const row = coverage[unit.kind] ??= { required: 0, checked: 0 };
      row.required++;
      if (credited.has(unit.id)) row.checked++;
      else missing.push(unit);
    }
    const questions = Array.from(leads.values(), ({ work, ...record }) => record);
    const unresolved = [...limits];
    for (const lead of questions) if (!lead.answer) unresolved.push(lead.focus + ': ' + lead.question);
    for (const [path, group] of grouped) {
      const rest = group.filter(u => !credited.has(u.id));
      if (rest.length) unresolved.push(path + ': ' + rest.length + ' unchecked source units');
    }
    if (queue.length) unresolved.push(queue.length + ' assignments pending');
    return {
      complete: !unresolved.length, pending: queue.length,
      parked: parked.map(({ focus, question, parent }) => ({ focus, question, parent })),
      coverage, missing, syntax, leads: questions,
      findings, sharedEvidence: sharedEvidence(findings), unresolved, decisions, credit: Object.fromEntries(credited),
    };
  }
  function retry() {
    requireValue(parked.length, 'No parked work to retry');
    for (const work of parked) queue.push(work);
    parked.length = 0;
  }
  function defer() {
    const work = queue.shift();
    work.issued = true;
    queue.push(work);
  }
  return { request, prepare, report, retry, current: () => queue[0], defer };
}
