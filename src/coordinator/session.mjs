import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freezeCases, validateCases } from '../corpus.mjs';
import { nonempty, onlyFields, requireValue } from './evidence.mjs';
import { review } from './review.mjs';
import { usageSummary, validateUsage } from './worker.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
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
  return { version: 2, session: randomUUID(), item, settings };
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
    requireValue([1, 2].includes(frozen.version) && stored.hash === hash(frozen), 'Changed snapshot');
    validateCases([frozen.item]);
  }
  const state = await review({ ...frozen.item, settings: frozen.settings }, frozen.version === 1);
  const calls = [];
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

  function accept(reply, replay = false) {
    const request = next();
    requireValue(request && request.requestId === reply?.requestId, 'Stale or unexpected requestId');
    validateUsage(reply.usage);
    const failed = reply.error !== undefined;
    if (failed) {
      onlyFields(reply, ['requestId', 'error', 'usage']);
      requireValue(nonempty(reply.error), 'Expected a failure reason');
    }
    const apply = failed ? state.defer : state.prepare(reply);
    record({ reply }, replay);
    apply();
    calls.push({
      requestId: request.requestId, phase: request.phase, focus: request.focus,
      paths: request.files.map(f => f.path), usage: reply.usage,
      excerpts: request.excerpts.map(({ path, start, end }) => ({ path, start, end })),
      ...(failed ? { error: String(reply.error) } : {}),
    });
  }

  if (dir && input === undefined) {
    const entries = readdirSync(dir).filter(f => /^\d+\.json$/.test(f));
    for (let i = 0; i < entries.length; i++) {
      const { digest, ...entry } = read(file(i));
      requireValue(digest === hash([chain, entry]), 'Changed journal entry ' + i);
      if (entry.action === 'retry') retry(true);
      else accept(entry.reply, true);
    }
  }

  function report() {
    const dispatch = dir && state.current() && file('sent-' + next().requestId);
    return structuredClone({
      snapshot: frozen.item.digest, scope: 'supplied files', commit: frozen.item.commit,
      dispatchUncertain: Boolean(dispatch && existsSync(dispatch)),
      ...state.report(), calls, metering: usageSummary(calls),
    });
  }

  async function run(worker) {
    const failed = new Set();
    while (state.current() && !failed.has(state.current())) {
      const job = state.current();
      const request = next();
      const { requestId } = request;
      // If interrupted after dispatch, require explicit reconciliation before
      // sending again. A manual submission can supply the recovered response.
      const sent = dir && file('sent-' + requestId);
      if (sent) {
        requireValue(!existsSync(sent), 'Dispatch uncertain. Reconcile and submit the pending requestId manually.');
        create(sent, { requestId });
      }
      let reply;
      try {
        reply = await worker(request);
        if (reply?.error !== undefined) throw new Error(String(reply.error));
        accept(structuredClone(reply));
      } catch (error) {
        let usage;
        try { validateUsage(reply?.usage); usage = structuredClone(reply?.usage); } catch { /* Unknown bill. */ }
        failed.add(job);
        accept({ requestId, error: error?.message || 'Worker failed', usage });
      }
    }
    return report();
  }
  return { next, submit: reply => accept(structuredClone(reply)), report, retry: () => retry(), run };
}
