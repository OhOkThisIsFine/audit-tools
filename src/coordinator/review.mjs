import { inventory, physicalLines } from './inventory.mjs';
import { planScope } from './scope.mjs';
import { clarifications } from './clarifications.mjs';
import { assessment, answerGuide, brief, caseGuide, links, onlyFields, paragraphs, requireValue,
  sharedEvidence, validateCaseParagraphs } from './evidence.mjs';
import { additions, identify, reconcile, supplement, validateStructure, validateUnits } from './structure.mjs';
import { job, residual, splitLines, targets } from './assignments.mjs';
import { boundaries } from './boundaries.mjs';
import { caseScope, comparison, followups, questions, pendingQuestions } from './followups.mjs';
import { mergeRanges } from './selection.mjs';
import { previewSelections } from './preview.mjs';
import { testGroups } from './test-groups.mjs';
import { repeatGuide, settledEvidence } from './settled.mjs';

export async function review(snapshot, collectDependencies = true, nestedSeeds = true, combineSource = true, overlapSeeds = true, groupTests = false, compareSettled = false) {
  const { files, task, settings, excluded = [] } = snapshot;
  const edges = boundaries(files);
  const plan = planScope(files, settings, edges);
  const selected = [...plan.active, ...plan.retired];
  const retired = new Set(plan.retired.map(f => f.path));
  const { units, gaps, syntax, dependencies } = await inventory(selected, collectDependencies);
  const syntaxByPath = new Map(syntax.map(row => [row.path, row]));
  const index = new Map(files.map(f => [f.path, f]));
  // Show every directory, including skipped paths available as evidence.
  // Names remain searchable through this reader's private frozen lookup.
  const directories = new Map();
  for (const path of index.keys()) {
    const prefix = path.slice(0, path.lastIndexOf('/') + 1);
    directories.set(prefix, (directories.get(prefix) ?? 0) + 1);
  }
  const catalog = { count: index.size, directories: [...directories] };
  const sourceLines = new Map(files.map(f => [f.path, splitLines(f.text)]));
  const grouped = new Map(selected.map(f => [f.path, []]));
  const counts = new Map(files.map(f => [f.path, physicalLines(f.text)]));
  const consumers = new Map(files.map(f => [f.path, []]));
  for (const { from, to, line } of edges) {
    if (!grouped.has(from)) continue;
    const unit = { id: 'u' + units.length.toString(36), kind: 'interaction', path: from,
      start: line, end: line, target: to, label: 'Line ' + line + ' uses ' + to };
    units.push(unit);
    consumers.get(to).push([from, line]);
  }
  // Keep the small progress view independent of the full report's inventory walk.
  const tally = {};
  function register(unit) {
    grouped.get(unit.path).push(unit);
    const row = tally[unit.kind] ??= { required: 0, checked: 0 };
    row.required++;
  }
  for (const unit of units) register(unit);
  const queue = selected.map(f => job(f.path, grouped.get(f.path)));
  // Only initial, active source assignments can host a fresh investigation.
  // Keep source order even as work moves through the queue.
  const untouched = new Set(queue.filter(({ focus }) => {
    const info = syntaxByPath.get(focus);
    return combineSource && !retired.has(focus) && counts.get(focus) && info.grammar && !info.manual;
  }));
  const groups = groupTests ? testGroups(untouched) : new WeakMap();
  const credited = new Map(), activeFindings = new Set();
  const decisions = [], parked = [], reopened = [];
  const limits = gaps.concat(excluded.map(e => e.path + ': ' + e.reason));
  const leads = followups(queue, parked, revoke, nestedSeeds, overlapSeeds ? index : undefined);
  const user = clarifications();
  const history = compareSettled ? settledEvidence(sourceLines, (id, fact) =>
    !leads.provisional(id) && !reopened.some(r => r.decision === id && r.facts.includes(fact.index)) &&
    fact.ids.every(unit => credited.get(unit) === id)) : undefined;

  // Clarifications are local to one assignment. Never carry a conclusion
  // across that boundary, even when all cited source lines are identical.
  function priorEvidence(work) {
    if (history && !user.context(groups.get(work)?.[0] ?? work, 'assess').clarifications) return history;
  }

  // Findings and credits may outlive their original assignment. Invalidate
  // only the original decision, never a fresh review of the same unit.
  function revoke(lead, siblings, requestId, entries) {
    const revoked = new Set();
    for (const entry of entries) {
      activeFindings.delete(entry.finding);
      for (const id of entry.ids) {
        if (credited.get(id) !== lead.initial) continue;
        revoked.add(id);
        credited.delete(id);
      }
    }
    if (revoked.size) {
      for (const unit of grouped.get(lead.focus)) {
        if (revoked.has(unit.id)) tally[unit.kind].checked--;
      }
    }
    if (entries.length) {
      reopened.push({ requestId, decision: lead.initial, facts: entries.map(e => e.index), units: [...revoked] });
    }
    // Revoke immediately, but compare once, after all answers that could
    // change this decision arrive. A slow sibling must not miss the recheck.
    if (siblings.some(s => !s.answer)) return;
    const ids = new Set(reopened.filter(r => r.decision === lead.initial).flatMap(r => r.units));
    if (!ids.size) return;
    const all = grouped.get(lead.focus);
    const work = residual(index.get(lead.focus), all.filter(u => ids.has(u.id)), requestId, all);
    for (const sibling of siblings) {
      if (sibling.impact === 'holds') continue;
      work.reconsider.push({ question: sibling.question, conclusion: sibling.conclusion,
        changed: sibling.impact.reopen.map(i => sibling.premises[i].fact.conclusion) });
      for (const path of sibling.paths) {
        work.sources.read.add(path);
        work.sources.check.add(path);
      }
    }
    queue.push(work);
  }

  function canSupplement(current) {
    return counts.get(current.focus) > 0 && current.units.some(u => u.kind === 'module');
  }

  // Each reader has private inputs. Only their assessor joins the two accounts.
  function* ready() {
    for (const work of queue) {
      const group = groups.get(work);
      if (group && group[0] !== work) continue;
      const { read, check } = work.readings;
      if (!read.length && !user.waiting(work, 'read')) yield { work, phase: 'read' };
      if (!check.length && !user.waiting(work, 'check')) yield { work, phase: 'check' };
      if (read.length && check.length && !user.waiting(work, 'assess')) yield { work, phase: 'assess' };
    }
  }

  function request(current, phase) {
    const { focus, question, readings, sources, lead } = current;
    const comparing = phase === 'assess';
    const manual = current.units.some(u => u.kind === 'structure');
    const paths = comparing ? new Set([...sources.read, ...sources.check]) : sources[phase];
    const excerpts = paths.has(focus) ? [] : current.excerpts;
    // Partial reads add expansion rights for the assessor only. Never turn
    // these paths into full-file inputs for later independent assignments.
    if (comparing) {
      for (const { path } of [...current.slices.read, ...current.slices.check]) paths.add(path);
    }
    const scope = lead && caseScope(lead.batch ?? [lead], current.paths);
    const mixed = Boolean(scope?.casePaths);
    const packet = {
      phase, task, settings, focus, question, files: [...paths].map(p => index.get(p)),
      ...user.context(current, phase),
      ...(retired.has(focus) ? { retirementCandidate: true } : {}),
      ...(current.alongside ? { alongside: true } : {}),
      excerpts,
      ...scope,
    };
    if (comparing) {
      const previous = priorEvidence(current)?.previous(current);
      return {
        ...packet, instructions: [assessment, previous && repeatGuide, manual && reconcile, lead && answerGuide(mixed),
          current.alongside && 'Assess the full focus file separately. Select lines and slots only with non-case paragraphs. Use forSource:true on independent leads about the focus file. Other leads are prerequisites. Link source paragraphs explicitly if a prerequisite affects their credit.',
          current.reconsider.length && 'Reassess changed premises against each new answer before restoring credit.',
        ].filter(Boolean).join('\n'),
        ...targets(current.units),
        ...(previous ? { previous } : {}),
        ...(lead ? { ...comparison(lead), caseParagraphs: current.caseParagraphs } : {}),
        ...(current.reconsider.length ? { reconsider: current.reconsider } : {}),
        ...(current.raised.length ? { raised: current.raised.map(q => q.question),
          raisedPaths: current.raised.map(q => q.paths) } : {}),
        ...(current.raised.some(q => q.forQuestion !== undefined)
          ? { raisedForQuestion: current.raised.map(q => q.forQuestion ?? null) } : {}),
        ...(current.raised.some(q => q.forSource)
          ? { raisedForSource: current.raised.map(q => Boolean(q.forSource)) } : {}),
        ...(Object.keys(current.structures).length ? { structures: current.structures } : {}),
        read: readings.read.map(p => p.body), check: readings.check.map(p => p.body),
      };
    }
    const perspective = phase === 'read' ? 'Start from what the source does.' :
      'Independently predict what users and callers need, then calculate the actual outcome.';
    const syntaxInfo = syntaxByPath.get(focus);
    const guidance = manual ? identify : canSupplement(current) ? supplement : '';
    const connections = current.units.filter(u => u.kind === 'interaction').map(u => [u.start, u.target]);
    const functions = groupTests ? current.units.filter(u => u.kind === 'function').map(u => [u.start, u.end]) : [];
    return {
      ...packet, instructions: [brief, perspective, guidance,
        current.alongside && 'Review the entire focus file and its interactions first. Then address each assigned case in a separate paragraph. Use forSource:true on independent leads about the focus file. Other leads are prerequisites.',
        lead && caseGuide(mixed, current.alongside)].filter(Boolean).join('\n'),
      excerpts: mergeRanges([...excerpts, ...current.slices[phase]])
        .filter(e => !paths.has(e.path)).map(e => ({
          ...e, text: sourceLines.get(e.path).slice(e.start - 1, e.end).join(''),
        })),
      ...(manual ? { structureRequired: true, grammar: syntaxInfo.grammar,
        diagnosticCount: syntaxInfo.diagnostics.length } : {}),
      ...(connections.length ? { connections } : {}),
      ...(functions.length ? { functions } : {}),
      ...(consumers.get(focus).length ? { consumers: consumers.get(focus) } : {}),
      catalog,
      ...(current.parent && !current.alongside && current.units.length ? { remaining: targets(current.units) } : {}),
    };
  }

  function structureIssue(current) {
    const { read, check } = current.structures;
    if (read.kind !== check.kind || read.kind === 'unknown') return 'Cannot credit unknown or conflicting source structure';
    if (read.kind === 'passive' && grouped.get(current.focus).some(u => u.kind === 'function')) {
      return 'Cannot credit passive text with an inventoried function';
    }
  }

  // The session validates the entire draft before looking for possible links.
  function inspect(current, reply) {
    if (!reply.facts) return;
    const structure = current.units.some(u => u.kind === 'structure');
    return previewSelections(current, reply.facts, sourceLines, structure && structureIssue(current));
  }

  // Validate the entire turn without modifying state. Journal before applying.
  function prepare(current, phase, reply, consulted, selectedRanges = []) {
    const { focus, readings, sources } = current;
    const { requestId } = reply;
    const slices = phase === 'assess' ? [] : mergeRanges([...current.slices[phase], ...selectedRanges]);
    function retain() {
      if (phase === 'assess') return;
      untouched.delete(current);
      for (const path of consulted) sources[phase].add(path);
      current.slices[phase] = slices;
    }
    if (reply.ask !== undefined) {
      const apply = user.ask(current, phase, reply);
      return () => {
        apply();
        retain();
      };
    }
    if (reply.need !== undefined) {
      onlyFields(reply, ['requestId', 'need', 'usage']);
      requireValue(phase !== 'assess' && Array.isArray(reply.need) && reply.need.length &&
        reply.need.every(p => index.has(p) && !sources[phase].has(p)), 'Request only new source paths');
      return () => {
        retain();
        for (const path of reply.need) sources[phase].add(path);
      };
    }
    const structure = current.units.find(u => u.kind === 'structure');
    const settled = priorEvidence(current);
    const fields = phase === 'assess' ? ['facts'] : ['text'];
    if (phase === 'assess' && settled) fields.push('repeats');
    if (phase !== 'assess') {
      if (current.lead) fields.push('caseParagraphs');
      if (structure) fields.push('structure');
      else if (canSupplement(current)) fields.push('extraUnits');
    }
    onlyFields(reply, ['requestId', 'leads', 'usage', ...fields]);
    const proposed = questions(reply, current, index, phase);
    if (phase !== 'assess') {
      const delivered = new Set([...sources[phase], ...consulted]);
      // Only this reader's delivered spans can support citations. The
      // assessor may expand those paths after the account has been accepted.
      const parts = paragraphs(reply.text, delivered, counts, mergeRanges([...current.excerpts, ...slices]), sourceLines);
      if (current.lead) validateCaseParagraphs(reply.caseParagraphs, current, parts, sourceLines);
      if (structure) validateStructure(reply.structure, counts.get(focus));
      if (reply.extraUnits !== undefined) validateUnits(reply.extraUnits, counts.get(focus));
      return () => {
        retain();
        readings[phase] = parts;
        if (current.lead) current.caseParagraphs[phase] = reply.caseParagraphs;
        current.receipts[phase] = requestId;
        if (structure) current.structures[phase] = reply.structure;
        if (reply.extraUnits?.length) current.structures[phase] = { units: reply.extraUnits };
        if (readings.read.length && readings.check.length && Object.keys(current.structures).length) {
          const all = grouped.get(focus);
          const extra = additions(focus, Object.values(current.structures), all, units.length);
          for (const unit of extra) {
            units.push(unit);
            register(unit);
            if (current.units !== all) current.units.push(unit);
          }
          // Newly discovered bodies can overturn an earlier manual inventory,
          // even when the new request concerns only the module.
          if (!structure && extra.length) {
            const manual = all.find(u => u.kind === 'structure');
            if (manual && credited.delete(manual.id)) {
              tally.structure.checked--;
              queue.push(job(focus, [manual], [focus], requestId));
            }
          }
        }
        current.raised.push(...proposed);
        if (readings.read.length && readings.check.length) settled?.seal(current);
      };
    }

    const repeats = reply.repeats === undefined ? [] : settled.account(current, reply.repeats);
    const result = links(reply, current, sourceLines, repeats);
    const raised = pendingQuestions(current, proposed, result);
    if (structure && result.credited.has(structure.id)) {
      const issue = structureIssue(current);
      requireValue(!issue, issue);
    }
    return (busy = new Set()) => {
      queue.splice(queue.indexOf(current), 1);
      for (const unit of current.units) {
        if (result.credited.has(unit.id) && !credited.has(unit.id)) tally[unit.kind].checked++;
      }
      for (const id of result.credited) credited.set(id, requestId);
      for (const entry of result.support) if (entry.finding) activeFindings.add(entry.finding);
      const decision = { requestId, focus, question: current.question, parent: current.parent,
        sources: current.receipts, facts: reply.facts,
        ...(repeats.length ? { repeats } : {}),
        ...(Object.keys(current.structures).length ? { structures: current.structures } : {}) };
      decisions.push(decision);
      const firstNew = queue.length;
      leads.apply(current, decision, result, raised);
      settled?.remember(current, decision, result.support);
      const rest = current.units.filter(u => !result.credited.has(u.id));
      if (rest.length) route(current, rest, requestId);
      if (untouched.size && !retired.has(focus)) pairSources(queue.slice(firstNew), requestId, busy);
      if (retired.size) queue.sort((a, b) => Number(retired.has(a.focus)) - Number(retired.has(b.focus)));
    };
  }

  function pairSources(added, requestId, busy) {
    // Route residual coverage first. Keep seeds, prerequisites and retries
    // on their own schedules. A whole batch must fit the same source.
    const choices = [];
    for (const work of added) {
      const { lead } = work;
      if (lead?.initial !== requestId || work.units.length) continue;
      const cases = lead.batch ?? [lead];
      if (cases.some(q => q.seed || q.parents.length)) continue;
      const hosts = [...untouched].filter(host => !busy.has(host) && cases.every(q => q.paths.includes(host.focus)));
      if (hosts.length) choices.push({ work, hosts });
    }
    // Give less flexible questions first choice, breaking ties in queue order.
    choices.sort((a, b) => a.hosts.length - b.hosts.length);
    for (const { work, hosts } of choices) {
      const host = hosts.find(candidate => untouched.has(candidate));
      if (!host) continue;
      untouched.delete(host);
      // Replace the object so both roles get new IDs. The lead retains its
      // original focus for impact, revocation and any later retry.
      queue[queue.indexOf(host)] = { ...work, focus: host.focus, units: host.units, alongside: true };
      queue.splice(queue.indexOf(work), 1);
    }
  }

  function route(current, rest, parent) {
    const { focus } = current;
    const stalled = current.parent && !current.alongside && rest.length === current.units.length;
    // A question that made no progress on attached coverage should not pass
    // the same bundle on to another unrelated question. Give it its own turn.
    if (!stalled && !current.reconsider.length) {
      // Only attach to work created by this decision, before any reservation.
      const fresh = queue.find(work => work.parent === parent && work.question && work.focus === focus &&
        !work.readings.read.length && !work.readings.check.length &&
        work.paths.includes(focus) && !work.units.length &&
        rest.every(u => u.kind !== 'interaction' || work.paths.includes(u.target)));
      if (fresh) {
        fresh.units = rest;
        return;
      }
    }
    const destination = stalled && !current.question ? parked : queue;
    const next = residual(index.get(focus), rest, parent, grouped.get(focus));
    if (current.reconsider.length) {
      next.reconsider = current.reconsider;
      for (const path of [...current.sources.read, ...current.sources.check]) {
        next.sources.read.add(path);
        next.sources.check.add(path);
      }
    }
    destination.push(next);
  }

  function progress() {
    const { answered, open } = leads.progress();
    let retiredPending = 0;
    for (const work of queue) if (retired.has(work.focus)) retiredPending++;
    const inventoryComplete = credited.size === units.length && !limits.length;
    const settled = !user.pending().length && !open;
    const scopeComplete = inventoryComplete && settled && !queue.length;
    const unresolved = work => work.raised.length || work.reconsider.length;
    const interactions = tally.interaction;
    return {
      complete: scopeComplete && !plan.report.limited, scopeComplete, inventoryComplete,
      dependenciesReconciled: settled && interactions?.checked === interactions?.required &&
        !queue.some(unresolved) && !parked.some(unresolved),
      pending: queue.length, parked: parked.length, findings: activeFindings.size, decisions: decisions.length,
      coverage: structuredClone(tally),
      progress: { activePending: queue.length - retiredPending, retiredPending, answered, open },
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
    const questions = leads.report();
    const findings = [...activeFindings];
    const unresolved = [...limits];
    for (const row of user.pending()) unresolved.push(row.focus + ' awaits user input: ' + row.question);
    for (const lead of questions) if (!lead.answer) unresolved.push(lead.focus + ': ' + lead.question);
    for (const [path, group] of grouped) {
      const rest = group.filter(u => !credited.has(u.id));
      if (rest.length) unresolved.push(path + ': ' + rest.length + ' unchecked source units');
    }
    if (queue.length) unresolved.push(queue.length + ' assignments pending');
    const scopeComplete = !unresolved.length;
    if (plan.report.limited) unresolved.push(plan.skipped.length + ' files explicitly outside the selected scope');
    const open = questions.filter(q => !q.answer);
    const provisional = new Set(open.map(q => q.decision));
    return {
      complete: !unresolved.length, scopeComplete, scopePlan: plan.report, pending: queue.length,
      questionsForUser: user.pending(), clarifications: user.history(),
      progress: {
        activePending: queue.filter(work => !retired.has(work.focus)).length,
        retiredPending: queue.filter(work => retired.has(work.focus)).length,
        answered: questions.length - open.length, open: open.length,
        provisionalDecisions: [...provisional],
      },
      parked: parked.map(({ focus, question, parent }) => ({ focus, question, parent })),
      coverage, missing, syntax, leads: questions, reopened,
      inventoryComplete: !missing.length && !limits.length,
      dependenciesReconciled: !user.pending().length && !open.length && !missing.some(u => u.kind === 'interaction') &&
        ![...queue, ...parked].some(work => work.raised.length || work.reconsider.length),
      findings, sharedEvidence: sharedEvidence(findings), unresolved, decisions, credit: Object.fromEntries(credited),
    };
  }
  function retry() {
    requireValue(parked.length, 'No parked work to retry');
    for (const work of parked) queue.push(work);
    parked.length = 0;
  }
  function defer(work) {
    untouched.delete(work);
    queue.splice(queue.indexOf(work), 1);
    queue.push(work);
  }
  return { ready, request, prepare, inspect, progress, report, retry, defer, user, dependencies, groups };
}
