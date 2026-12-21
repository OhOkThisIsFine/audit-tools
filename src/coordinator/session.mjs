import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { freezeCases, validateCases } from '../corpus.mjs';
import { nonempty, onlyFields, requireValue } from './evidence.mjs';
import { physicalLines } from './inventory.mjs';
import { review } from './review.mjs';
import { isEnvelope, isNodeWorker, usageSummary, validateUsage } from './worker.mjs';
import { createLookup, deliveries, readDependencies, readReservation } from './lookup.mjs';
import { dependencyIndex, mergeRanges } from './selection.mjs';
import { previewScope } from './scope.mjs';
import { reviewGuide, reviewerView } from './view.mjs';
import { connectionAnchors } from './anchors.mjs';
import { citationPairs } from './pairing.mjs';
import { createReviewer } from './reviewer.mjs';
import { compileGuide } from './compile.mjs';
import { compileDraft, previewTests, testPacket } from './test-groups.mjs';
import { readerGaps } from './reader-gaps.mjs';
export { sourceFor } from './lookup.mjs';

const version = 17;
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const read = path => JSON.parse(readFileSync(path, 'utf8'));

// Publish a complete record without replacing another session's acceptance.
function create(path, value) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', flush: true });
  try { linkSync(tmp, path); } finally { unlinkSync(tmp); }
}

async function freeze(input) {
  const { task, settings = {}, ...source } = input;
  requireValue(settings && typeof settings === 'object' && !Array.isArray(settings), 'Expected settings object');
  const [item] = await freezeCases([{ ...source, task, id: 'packet', split: 'development' }]);
  return { version, session: randomUUID(), item, settings };
}

export async function preview(input) {
  const { item, settings } = await freeze(structuredClone(input));
  return previewScope(item, settings);
}

// Dispatch identifies the coordinator's handoff, not a model context. Only
// the host at the model boundary can report isolation and input truncation.
function dispatchFor(request, channel) {
  return {
    channel, invocationId: channel === 'manual' ? null : randomUUID(),
    packetDigest: hash(request), freshProcess: null, reconciled: false, receipt: null,
  };
}

function hostReceipt(value) {
  onlyFields(value, ['contextId', 'inheritedHistory', 'truncated', 'packetDigest']);
  requireValue(nonempty(value.contextId) && value.contextId.trim() === value.contextId &&
    typeof value.inheritedHistory === 'boolean' && typeof value.truncated === 'boolean' &&
    typeof value.packetDigest === 'string' && /^[0-9a-f]{64}$/.test(value.packetDigest),
    'Invalid host delivery receipt');
  return structuredClone(value);
}

// Hints change the packet digest. Produce them before dispatch, without
// changing which files were delivered or what a reply must establish.
function guidedView(packet, dependencies) {
  const details = {};
  if (packet.phase === 'assess') {
    const pairs = citationPairs(packet);
    if (pairs.length) details.pairs = pairs;
  } else if (packet.connections?.length) {
    const anchors = connectionAnchors(packet, dependencies);
    if (anchors.length) details.anchors = anchors;
  }
  const view = reviewerView({ ...packet, ...details });
  view.guide = reviewGuide(view);
  return view;
}

// Omit dir for an ephemeral benchmark attempt. A durable run stores the
// snapshot once and regenerates requests from its accepted journal on resume.
export async function openSession(dir, input = undefined) {
  const file = name => join(dir, name + '.json');
  let frozen;
  if (input !== undefined) {
    frozen = await freeze(structuredClone(input));
  } else {
    const stored = read(file('snapshot'));
    frozen = stored.frozen;
    requireValue([11, 12, 13, 14, 15, 16, version].includes(frozen?.version),
      'Unsupported journal version. Replay with the original coordinator or start a new review.');
    requireValue(stored.hash === hash(frozen), 'Changed snapshot');
    validateCases([frozen.item]);
  }
  const fresh = input !== undefined;
  // Assignment order enters request IDs. Old journals must retain their
  // exact investigation groups, including work not yet reserved.
  const combineSource = frozen.version >= 14;
  const state = await review({ ...frozen.item, settings: frozen.settings }, fresh,
    frozen.version >= 13, combineSource, frozen.version >= 15, frozen.version >= 16, frozen.version >= 17);
  const dependencies = dependencyIndex(() => fresh ? state.dependencies : readDependencies(dir, frozen.dependencyDigest));
  if (fresh) frozen.dependencyDigest = hash(state.dependencies);
  if (dir && input !== undefined) {
    mkdirSync(dir);
    create(file('dependencies'), state.dependencies);
    create(file('snapshot'), { frozen, hash: hash(frozen) });
  }
  const calls = [];
  let failures = 0;
  const contexts = new Set();
  const responseBytes = { readers: 0, assessments: 0, selections: 0 };
  const byPath = new Map(frozen.item.files.map(f => [f.path, f]));
  const lengths = new Map(frozen.item.files.map(({ path, text }) => [path, physicalLines(text)]));
  const snapshot = hash(frozen);
  let chain = snapshot;
  let ordinal = 0;

  // IDs are fixed when a role first becomes ready. Independent replies may
  // advance the journal while this particular packet is still outstanding.
  const roles = new WeakMap();
  const reservations = new Map();
  const markers = new Map();
  const ready = new Map();
  let automatic = false;
  function refresh(completed = undefined) {
    if (completed) roles.get(completed.work).delete(completed.phase);
    ready.clear();
    for (const { work, phase } of state.ready()) {
      if (!roles.has(work)) roles.set(work, new Map());
      const slots = roles.get(work);
      if (!slots.has(phase)) {
        const requestId = hash([chain, ready.size, work.focus, phase]);
        slots.set(phase, { requestId, work, phase });
      }
      const slot = slots.get(phase);
      ready.set(slot.requestId, slot);
    }
  }
  refresh();

  function packet(slot) {
    const group = state.groups.get(slot.work);
    if (group) {
      const members = group.map(work => state.request(work, slot.phase));
      const view = testPacket(slot.requestId, members, dependencies);
      view.instructions += '\n' + compileGuide(slot.phase);
      return structuredClone(view);
    }
    const raw = { requestId: slot.requestId, ...state.request(slot.work, slot.phase) };
    if (frozen.version >= 16) raw.instructions += '\n' + compileGuide(slot.phase);
    // Keep the exact dispatch bytes for existing journals, including live
    // reservations. Never try another projection on a digest mismatch.
    return structuredClone(frozen.version === 11 ? reviewerView(raw) : guidedView(raw, dependencies));
  }

  // An assessor can expand the union supplied by the two readers. A reader
  // has an independent lookup over the frozen inventory, as before.
  function lookupFor(id, request = undefined) {
    const files = ready.get(id).phase === 'assess'
      ? (request ?? next(id)).files.map(f => byPath.get(f.path)) : frozen.item.files;
    const lookup = createLookup(files, dir, id, dependencies);
    return Object.assign(lookup, { validate: (reply, preview) => validate(id, reply, lookup, preview) });
  }

  // A lookup after next() binds that role to this manual handoff. Without a
  // reservation a restarted host could dispatch the same work a second time.
  const manualLookups = new Map();
  function source(id, paths) {
    requireValue(ready.has(id) && !automatic && (!reservations.size || reservations.get(id)?.channel === 'manual'),
      'Expected a manual request');
    if (!reservations.has(id)) reserve(ready.get(id), 'manual');
    if (!manualLookups.has(id)) manualLookups.set(id, lookupFor(id));
    return manualLookups.get(id)(paths);
  }

  function next(id = undefined) {
    const slot = id === undefined ? ready.values().next().value : ready.get(id);
    if (id !== undefined) requireValue(slot, 'Stale or unexpected requestId');
    return slot ? packet(slot) : null;
  }

  // Keep the journal inside the trusted host. A private tool gets only
  // the active role's formatted request, lookup and draft check.
  function reviewer(id) {
    assertCurrent();
    requireValue(reservations.get(id)?.channel === 'manual', 'Expected a reserved manual reviewer');
    return createReviewer(next(id), queries => {
      assertCurrent();
      return source(id, queries);
    }, (draft, preview) => {
      assertCurrent();
      return validate(id, draft, undefined, preview);
    });
  }

  function record(entry, replay) {
    const digest = hash([chain, entry]);
    if (dir && !replay) create(file(ordinal), { ...entry, digest });
    chain = digest;
    ordinal++;
  }

  function retry(replay = false) {
    requireValue(state.progress().parked, 'No parked work to retry');
    requireValue(!ready.size, 'Resolve pending dispatches before retrying parked work');
    record({ action: 'retry' }, replay);
    state.retry();
    refresh();
  }

  function answer(value, replay = false) {
    requireValue(!automatic, 'Wait for automatic dispatch to return before answering');
    const apply = state.user.prepareAnswer(value);
    record({ action: 'answer', value }, replay);
    apply();
    refresh();
  }

  // Review prepares changes without applying them. A draft can exercise the
  // exact same evidence checks while the original context is still alive.
  function parts(slot, reply) {
    const group = state.groups.get(slot.work);
    if (!group || !reply.tests) return [{ work: slot.work, reply }];
    return group.map((work, index) => {
      const { focus, ...part } = reply.tests[index];
      return { work, reply: { ...part, requestId: hash([slot.requestId, index, focus]) } };
    });
  }

  function prepare(slot, entries, paths, ranges, request) {
    const extra = slot.phase === 'assess' ? [] : request?.tests
      ? [...new Set([...paths, ...request.files.map(f => f.path)])] : paths;
    // A clarification or need round can carry private ranges into a new ID.
    // Credit exactly those displayed spans on every member of this role.
    const spans = request?.tests && request.excerpts.length
      ? [...ranges, ...request.excerpts.map(({ path, start, end }) => ({ path, start, end }))] : ranges;
    // Stage every member before journaling or applying any one of them.
    const actions = entries.map(({ work, reply }) => state.prepare(work, slot.phase, reply, extra, spans));
    return busy => { for (const action of actions) action(busy); };
  }

  function manualEvidence(id) {
    return dir && reservations.has(id) ? deliveries(dir, id) : manualLookups.get(id);
  }

  function validate(id, reply, lookup = undefined, preview = false) {
    const slot = ready.get(id);
    requireValue(slot && reservations.has(id) && id === reply?.requestId &&
      (lookup || reservations.get(id).channel === 'manual'), 'Expected a draft for this reservation');
    const { paths = [], ranges = [] } = lookup ?? manualEvidence(id) ?? {};
    validateUsage(reply.usage);
    const request = (reply.rows !== undefined || state.groups.has(slot.work) ||
      (preview && slot.phase !== 'assess')) ? packet(slot) : undefined;
    const copy = compileDraft(request ?? {}, structuredClone(reply));
    const entries = parts(slot, copy);
    prepare(slot, entries, paths, ranges, request);
    if (!preview) return true;
    const remaining = previewTests(request, copy, (part, draft, index) => slot.phase === 'assess'
      ? state.inspect(entries[index].work, draft) : readerGaps(part, draft));
    return remaining ? { ok: true, requestId: id, remaining } : { ok: true, requestId: id };
  }

  // The manual host already owns the assignment. Avoid regenerating the
  // source windows and citation index just to report the omitted selections.
  function inspect(reply) {
    const result = validate(reply?.requestId, reply, undefined, true);
    if (result !== true) return result.remaining;
  }

  function accept(reply, dispatch, replay = false, recordedBusy = []) {
    const slot = ready.get(reply?.requestId);
    requireValue(slot, 'Stale or unexpected requestId');
    const request = packet(slot);
    requireValue(dispatch?.packetDigest === hash(request), 'Dispatch does not match the current packet');
    validateUsage(reply.usage);
    const failed = reply.error !== undefined;
    const { receipt } = dispatch;
    if (failed) {
      onlyFields(reply, ['requestId', 'error', 'usage']);
      requireValue(nonempty(reply.error), 'Expected a failure reason');
    } else if (receipt) {
      requireValue(receipt.packetDigest === dispatch.packetDigest, 'Host received a different packet');
      requireValue(!receipt.truncated, 'Host reported truncated input');
      requireValue(!receipt.inheritedHistory, 'Host reported inherited history');
      requireValue(!contexts.has(receipt.contextId), 'Host reused a review context');
    }
    const extra = dispatch.consulted ?? [];
    const selected = dispatch.selected ?? [];
    const indexed = new Set(request.files.map(f => f.path));
    const assessing = slot.phase === 'assess';
    const allowed = path => assessing ? indexed.has(path) : lengths.has(path);
    requireValue(Array.isArray(extra) && extra.every(allowed), 'Invalid lookup paths');
    requireValue(Array.isArray(selected) && selected.every(r => allowed(r?.path) &&
      Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) &&
      r.start >= 1 && r.start <= r.end && r.end <= lengths.get(r.path)), 'Invalid lookup ranges');
    const canonical = compileDraft(request, reply);
    const entries = parts(slot, canonical);
    const apply = failed ? () => state.defer(slot.work) : prepare(slot, entries, extra, selected, request);
    // Reservation files disappear as replies arrive. Replay must still know
    // which source packets were already issued when these questions arose.
    const candidates = new Set();
    for (const { work, reply: part } of entries) {
      if (!combineSource || !assessing || !part.facts || failed) continue;
      for (const lead of [...work.raised, ...part.leads]) {
        for (const path of lead.paths ?? []) candidates.add(path);
      }
    }
    const relevant = id => {
      const other = ready.get(id);
      return other && other.phase !== 'assess' && candidates.has(other.work.focus);
    };
    const busy = replay || !candidates.size ? recordedBusy : [...reservations.keys()].filter(relevant).sort();
    requireValue(Array.isArray(busy) && busy.every(relevant), 'Invalid concurrent review reservations');
    record({ reply, dispatch, ...(busy.length ? { busy } : {}) }, replay);
    apply(new Set(busy.map(id => ready.get(id).work)));
    refresh(slot);
    // Measure the wire cost of selection fields, never infer billed tokens.
    for (const part of reply.tests ?? [reply]) {
      if (part.rows) {
        if (assessing) {
          responseBytes.assessments += bytes(part.rows);
          for (const row of part.rows) {
            responseBytes.selections += bytes(row) - bytes([row[2], ...row.slice(5)]);
          }
        } else responseBytes.readers += bytes(part.rows);
      } else if (assessing && part.facts) {
        responseBytes.assessments += bytes(part.facts);
        for (const fact of part.facts) {
          const { read, check, slots, lines, ...analysis } = fact;
          responseBytes.selections += bytes(fact) - bytes(analysis);
        }
      } else if (part.text) responseBytes.readers += Buffer.byteLength(part.text);
    }
    if (receipt) contexts.add(receipt.contextId);
    const excerpts = request.excerpts.map(({ path, start, end }) => ({ path, start, end }));
    const paths = [...new Set([...indexed, ...extra, ...selected.map(r => r.path)])];
    const expanded = new Set(extra);
    const spans = request.files.flatMap(({ path, lines, spans }) => {
      if (expanded.has(path)) return [];
      if (!lines) return [{ path, start: 0, end: 0 }];
      return spans.map(([start, end]) => ({ path, start, end }));
    });
    const full = [...expanded].map(path => {
      const end = lengths.get(path);
      return { path, start: end ? 1 : 0, end };
    });
    const ranges = [...spans, ...full, ...excerpts.filter(e => !expanded.has(e.path))];
    calls.push({
      requestId: request.requestId, phase: request.phase, focus: request.focus,
      ...(canonical.tests ? { tests: entries.map(({ work, reply: part }) =>
        ({ focus: work.focus, requestId: part.requestId })) } : {}),
      paths, usage: reply.usage, excerpts,
      dispatch: { ...dispatch, ranges: selected.length ? mergeRanges([...ranges, ...selected]) : ranges,
        outcome: failed ? 'failed' : 'accepted' },
      ...(failed ? { error: String(reply.error) } : {}),
    });
    if (failed) failures++;
    manualLookups.delete(request.requestId);
    markers.delete(request.requestId);
    if (reservations.delete(request.requestId) && dir) {
      // The entry already retired this ID. Recovery ignores a leftover marker.
      try { unlinkSync(file('sent-' + request.requestId)); } catch { /* best effort */ }
    }
  }

  if (dir && input === undefined) {
    const entries = readdirSync(dir);
    const count = entries.filter(f => /^\d+\.json$/.test(f)).length;
    for (let i = 0; i < count; i++) {
      const { digest, ...entry } = read(file(i));
      requireValue(digest === hash([chain, entry]), 'Changed journal entry ' + i);
      if (entry.action === 'retry') retry(true);
      else if (entry.action === 'answer') answer(entry.value, true);
      else accept(entry.reply, entry.dispatch, true, entry.busy);
    }
    // A crash between append and marker cleanup leaves a retired marker.
    // Only a still-live role can be uncertain or accept a recovered result.
    for (const name of entries) {
      const id = /^sent-([a-f0-9]{64})\.json$/.exec(name)?.[1];
      if (!ready.has(id)) continue;
      const sent = readReservation(join(dir, name));
      const { dispatch } = sent;
      const request = next(id);
      requireValue(sent.requestId === id && sent.snapshot === snapshot && sent.phase === ready.get(id).phase &&
        dispatch?.packetDigest === hash(request) &&
        (sent.phase !== 'assess' || hash(sent.paths ?? []) === hash(request.files.map(f => f.path))) &&
        ['manual', 'node', 'callback'].includes(dispatch.channel) &&
        (dispatch.channel === 'manual' || nonempty(dispatch.invocationId)) &&
        dispatch.receipt === null && dispatch.freshProcess === null && dispatch.reconciled === false,
        'Changed dispatch marker');
      reservations.set(id, dispatch);
      markers.set(id, hash(sent));
    }
  }

  // A persistent host is the sole writer. A second process can reserve a
  // ready role without advancing the journal, so check both kinds of change.
  function assertCurrent() {
    if (!dir) return;
    const changed = 'Journal or reservations changed. Reopen the session.';
    requireValue(!existsSync(file(ordinal)), changed);
    for (const name of readdirSync(dir)) {
      const id = /^sent-([a-f0-9]{64})\.json$/.exec(name)?.[1];
      if (ready.has(id)) requireValue(markers.has(id), changed);
    }
    for (const [id, digest] of markers) {
      requireValue(hash(readReservation(file('sent-' + id))) === digest, changed);
    }
  }

  function outstanding() {
    const rows = [];
    for (const [requestId, { work, phase }] of ready) {
      const dispatch = reservations.get(requestId);
      if (dispatch) rows.push({ requestId, phase, focus: work.focus, channel: dispatch.channel });
    }
    return rows;
  }

  function progress() {
    return {
      ...state.progress(), calls: calls.length, failed: failures, outstanding: outstanding(),
      questionsForUser: structuredClone(state.user.pending()),
    };
  }

  function report() {
    const pending = [...reservations.values()].find(d => d.channel !== 'manual') ?? null;
    const manual = calls.filter(c => c.dispatch.channel === 'manual').length;
    const reported = calls.filter(c => c.dispatch.receipt).length;
    const reviewReport = state.report();
    const delivered = new Set(calls.flatMap(c => c.dispatch.ranges.map(r => r.path)));
    const skippedEvidence = reviewReport.scopePlan.skipped.filter(p => delivered.has(p));
    return structuredClone({
      snapshot: frozen.item.digest, scope: reviewReport.scopePlan.limited ? 'selected files' : 'supplied files',
      commit: frozen.item.commit, outstanding: outstanding(), dispatchUncertain: Boolean(pending),
      delivery: {
        manual, automatic: calls.length - manual, pending,
        freshProcesses: calls.filter(c => c.dispatch.freshProcess).length,
        reported, unknown: calls.length - reported,
      },
      ...reviewReport, skippedEvidence, calls, metering: usageSummary(calls), responseBytes,
    });
  }

  function reserve(slot, channel) {
    const request = packet(slot);
    const dispatch = dispatchFor(request, channel);
    const { requestId, phase } = request;
    if (dir) {
      requireValue(!existsSync(file(ordinal)), 'Journal advanced. Reopen the session.');
      const paths = phase === 'assess' ? request.files.map(f => f.path) : undefined;
      const marker = { requestId, phase, snapshot, ordinal, dispatch, paths };
      const digest = hash(marker);
      create(file('sent-' + requestId), { ...marker, digest });
      markers.set(requestId, digest);
    }
    reservations.set(requestId, dispatch);
    return request;
  }

  // Capacity is total host capacity, including already issued work. A repeated
  // poll cannot return a second copy of an outstanding paid assignment.
  function claim(capacity) {
    requireValue(!automatic && outstanding().every(r => r.channel === 'manual'),
      'Reconcile automatic dispatches before claiming manual work');
    requireValue(Number.isSafeInteger(capacity) && capacity > 0, 'Expected positive review capacity');
    const requests = [];
    for (const slot of ready.values()) {
      if (reservations.size >= capacity) break;
      if (!reservations.has(slot.requestId)) requests.push(reserve(slot, 'manual'));
    }
    return { requests, outstanding: outstanding(), questionsForUser: structuredClone(state.user.pending()) };
  }

  // A worker attempt or a host delivery receipt represents actual work, even
  // if its response is invalid. Preserve valid usage and leave the phase open.
  function receive(requestId, dispatch, result) {
    const wrapped = isEnvelope(result);
    const reply = wrapped ? result.reply : result;
    const before = ordinal;
    try {
      if (wrapped) {
        onlyFields(result, ['reply', 'receipt']);
        dispatch.receipt = hostReceipt(result.receipt);
      }
      if (reply?.error !== undefined) throw new Error(String(reply.error));
      accept(structuredClone(reply), dispatch);
      return true;
    } catch (error) {
      // A callback can return an uncloneable reply. Its DataCloneError also
      // has a code, but the attempt still needs to be recorded and billed.
      if (ordinal !== before || (error.code && error.name !== 'DataCloneError')) throw error;
      let usage;
      try { validateUsage(reply?.usage); usage = structuredClone(reply?.usage); } catch { /* Unknown bill. */ }
      const reason = nonempty(error?.message) ? error.message : 'Worker failed';
      accept({ requestId, error: reason, usage }, dispatch);
      return false;
    }
  }

  function submitResult(value) {
    requireValue(!automatic, 'Cannot submit while automatic review is running');
    const wrapped = isEnvelope(value);
    const id = (wrapped ? value.reply : value)?.requestId;
    requireValue(ready.has(id), 'Stale or unexpected requestId');
    if (combineSource && ready.get(id).phase === 'assess') assertCurrent();
    const pending = reservations.get(id);
    requireValue(pending || !reservations.size, 'Reply is not for a reserved requestId');
    const dispatch = pending ? { ...pending, reconciled: pending.channel !== 'manual' } : dispatchFor(next(id), 'manual');
    const { paths, ranges } = manualEvidence(id) ?? {};
    if (paths?.length) dispatch.consulted = paths;
    if (ranges?.length) dispatch.selected = ranges;
    if (wrapped) receive(id, dispatch, value);
    else accept(structuredClone(value), dispatch);
    const { requestId, error, dispatch: { outcome, reconciled } } = calls.at(-1);
    return { requestId, outcome, reconciled, ...(error ? { error } : {}) };
  }

  function submit(value) {
    return submitResult(value).reconciled;
  }

  async function run(worker, capacity = availableParallelism()) {
    requireValue(Number.isSafeInteger(capacity) && capacity > 0, 'Expected positive review capacity');
    requireValue(!automatic && !reservations.size, 'Dispatch uncertain. Reconcile and submit reserved requests before automatic review.');
    automatic = true;
    try { return await drain(worker, capacity); }
    finally { automatic = false; }
  }

  async function drain(worker, capacity) {
    const failed = new Set(), running = new Map();
    const channel = isNodeWorker(worker) ? 'node' : 'callback';

    async function invoke(slot, request) {
      const id = slot.requestId;
      const dispatch = { ...reservations.get(id) };
      const lookup = lookupFor(id, request);
      let result;
      try {
        result = channel === 'node'
          ? await worker(request, () => { dispatch.freshProcess = true; }, lookup)
          : await worker(request, lookup);
      } catch (error) {
        result = { error: error?.message || 'Worker failed', usage: error?.usage };
      }
      const { paths, ranges } = lookup;
      if (paths.length) dispatch.consulted = paths;
      if (ranges.length) dispatch.selected = ranges;
      return { slot, dispatch, result };
    }

    while (true) {
      for (const slot of ready.values()) {
        if (running.size >= capacity) break;
        if (running.has(slot.requestId) || failed.has(slot.work)) continue;
        const request = reserve(slot, channel);
        running.set(slot.requestId, invoke(slot, request));
      }
      if (!running.size) return report();
      // The coordinator is the sole writer. One completion frees a lane
      // immediately, without waiting for a batch or an unrelated slow file.
      const { slot, dispatch, result } = await Promise.race(running.values());
      running.delete(slot.requestId);
      if (combineSource && slot.phase === 'assess') assertCurrent();
      if (!receive(slot.requestId, dispatch, result)) failed.add(slot.work);
    }
  }
  return {
    journalVersion: frozen.version,
    next, source, reviewer, submit, submitResult, progress, report, claim, outstanding, assertCurrent,
    validate: reply => validate(reply?.requestId, reply), inspect,
    answer: value => answer(value), retry: () => retry(), run,
  };
}
