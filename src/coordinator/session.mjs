import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freezeCases, validateCases } from '../corpus.mjs';
import { nonempty, onlyFields, requireValue } from './evidence.mjs';
import { physicalLines } from './inventory.mjs';
import { review } from './review.mjs';
import { isEnvelope, isNodeWorker, usageSummary, validateUsage } from './worker.mjs';

const version = 3;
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

// Omit dir for an ephemeral benchmark attempt. A durable run stores the
// snapshot once and regenerates requests from its accepted journal on resume.
export async function openSession(dir, input = undefined) {
  const file = name => join(dir, name + '.json');
  let frozen;
  if (input !== undefined) {
    frozen = await freeze(structuredClone(input));
    if (dir) {
      mkdirSync(dir);
      create(file('snapshot'), { frozen, hash: hash(frozen) });
    }
  } else {
    const stored = read(file('snapshot'));
    frozen = stored.frozen;
    requireValue(frozen?.version === version, 'Unsupported journal version. Start a new review.');
    requireValue(stored.hash === hash(frozen), 'Changed snapshot');
    validateCases([frozen.item]);
  }
  const state = await review({ ...frozen.item, settings: frozen.settings });
  const calls = [];
  const contexts = new Set();
  const responseBytes = { readers: 0, assessments: 0, selections: 0 };
  const lengths = new Map(frozen.item.files.map(({ path, text }) => [path, physicalLines(text)]));
  let chain = hash(frozen);
  let ordinal = 0;

  function next() {
    const payload = state.request();
    if (!payload) return null;
    return { requestId: hash([chain, payload]), ...structuredClone(payload) };
  }

  function record(entry, replay) {
    const digest = hash([chain, entry]);
    if (dir && !replay) create(file(ordinal), { ...entry, digest });
    chain = digest;
    ordinal++;
  }

  function retry(replay = false) {
    requireValue(state.report().parked.length, 'No parked work to retry');
    requireValue(!state.current(), 'Resolve pending dispatches before retrying parked work');
    record({ action: 'retry' }, replay);
    state.retry();
  }

  function accept(reply, dispatch, replay = false) {
    const request = next();
    requireValue(request && request.requestId === reply?.requestId, 'Stale or unexpected requestId');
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
    const apply = failed ? state.defer : state.prepare(reply);
    record({ reply, dispatch }, replay);
    apply();
    // Measure the wire cost of selection fields, never infer billed tokens.
    if (!failed && request.phase === 'assess') {
      responseBytes.assessments += bytes(reply.facts);
      for (const fact of reply.facts) {
        const { read, check, slots, lines, ...analysis } = fact;
        responseBytes.selections += bytes(fact) - bytes(analysis);
      }
    } else if (reply.text) responseBytes.readers += Buffer.byteLength(reply.text);
    if (receipt) contexts.add(receipt.contextId);
    const excerpts = request.excerpts.map(({ path, start, end }) => ({ path, start, end }));
    const full = request.files.map(({ path }) => {
      const end = lengths.get(path);
      return { path, start: end ? 1 : 0, end };
    });
    calls.push({
      requestId: request.requestId, phase: request.phase, focus: request.focus,
      paths: request.files.map(f => f.path), usage: reply.usage, excerpts,
      dispatch: { ...dispatch, ranges: [...full, ...excerpts], outcome: failed ? 'failed' : 'accepted' },
      ...(failed ? { error: String(reply.error) } : {}),
    });
  }

  if (dir && input === undefined) {
    const entries = readdirSync(dir).filter(f => /^\d+\.json$/.test(f));
    for (let i = 0; i < entries.length; i++) {
      const { digest, ...entry } = read(file(i));
      requireValue(digest === hash([chain, entry]), 'Changed journal entry ' + i);
      if (entry.action === 'retry') retry(true);
      else accept(entry.reply, entry.dispatch, true);
    }
  }

  function interrupted(request) {
    const path = dir && request && file('sent-' + request.requestId);
    if (!path || !existsSync(path)) return null;
    const { requestId, dispatch } = read(path);
    requireValue(requestId === request.requestId && dispatch?.packetDigest === hash(request) &&
      ['node', 'callback'].includes(dispatch.channel) && nonempty(dispatch.invocationId) &&
      dispatch.receipt === null && dispatch.freshProcess === null && dispatch.reconciled === false,
      'Changed dispatch marker');
    return dispatch;
  }

  function report() {
    const pending = interrupted(dir && next());
    const manual = calls.filter(c => c.dispatch.channel === 'manual').length;
    const reported = calls.filter(c => c.dispatch.receipt).length;
    return structuredClone({
      snapshot: frozen.item.digest, scope: 'supplied files', commit: frozen.item.commit,
      dispatchUncertain: Boolean(pending),
      delivery: {
        manual, automatic: calls.length - manual, pending,
        freshProcesses: calls.filter(c => c.dispatch.freshProcess).length,
        reported, unknown: calls.length - reported,
      },
      ...state.report(), calls, metering: usageSummary(calls), responseBytes,
    });
  }

  // A worker attempt or a host delivery receipt represents actual work, even
  // if its response is invalid. Preserve valid usage and leave the phase open.
  function receive(requestId, dispatch, result) {
    const wrapped = isEnvelope(result);
    const reply = wrapped ? result.reply : result;
    try {
      if (wrapped) {
        onlyFields(result, ['reply', 'receipt']);
        dispatch.receipt = hostReceipt(result.receipt);
      }
      if (reply?.error !== undefined) throw new Error(String(reply.error));
      accept(structuredClone(reply), dispatch);
      return true;
    } catch (error) {
      let usage;
      try { validateUsage(reply?.usage); usage = structuredClone(reply?.usage); } catch { /* Unknown bill. */ }
      const reason = nonempty(error?.message) ? error.message : 'Worker failed';
      accept({ requestId, error: reason, usage }, dispatch);
      return false;
    }
  }

  function submit(value) {
    const request = next();
    const wrapped = isEnvelope(value);
    requireValue(request && request.requestId === (wrapped ? value.reply : value)?.requestId,
      'Stale or unexpected requestId');
    const pending = interrupted(request);
    const dispatch = pending ? { ...pending, reconciled: true } : dispatchFor(request, 'manual');
    if (wrapped) receive(request.requestId, dispatch, value);
    else accept(structuredClone(value), dispatch);
  }

  async function run(worker) {
    const failed = new Set();
    while (state.current() && !failed.has(state.current())) {
      const job = state.current();
      const request = next();
      const { requestId } = request;
      const dispatch = dispatchFor(request, isNodeWorker(worker) ? 'node' : 'callback');
      // If interrupted after dispatch, require explicit reconciliation before
      // sending again. A manual submission can supply the recovered response.
      const sent = dir && file('sent-' + requestId);
      if (sent) {
        requireValue(!existsSync(sent), 'Dispatch uncertain. Reconcile and submit the pending requestId manually.');
        create(sent, { requestId, dispatch });
      }
      let result;
      try {
        result = dispatch.channel === 'node'
          ? await worker(request, () => { dispatch.freshProcess = true; })
          : await worker(request);
      } catch (error) {
        result = { error: error?.message || 'Worker failed', usage: error?.usage };
      }
      if (!receive(requestId, dispatch, result)) failed.add(job);
    }
    return report();
  }
  return { next, submit, report, retry: () => retry(), run };
}
