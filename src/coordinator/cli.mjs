import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { reviewerView, textPage, viewPage } from './view.mjs';
import { createReviewer } from './reviewer.mjs';
import { sourceFor, verifyPacket } from './lookup.mjs';
import { sourceView } from './paths.mjs';
import { nodeWorker } from './worker.mjs';

const usage = `Coordinate independent functional reviews of a frozen snapshot.

audit-tools coordinate preview INPUT
audit-tools coordinate serve [INPUT] --state DIR [--jobs N]
audit-tools coordinate start INPUT --state DIR [--jobs N] [--worker SCRIPT]
audit-tools coordinate next --state DIR [--jobs N] [--worker SCRIPT]
audit-tools coordinate submit REPLY --state DIR [--jobs N] [--worker SCRIPT]
audit-tools coordinate answer ANSWER --state DIR [--jobs N] [--worker SCRIPT]
audit-tools coordinate retry --state DIR [--jobs N] [--worker SCRIPT]
audit-tools coordinate next --state DIR --request ID
audit-tools coordinate view PACKET [INDEX[:LINE[-END]] ...] [--bytes N [--offset N]]
audit-tools coordinate read PACKET [--section NAME] [--bytes N [--offset N]]
audit-tools coordinate read PACKET --state DIR (--targets | --validate DRAFT | SELECTOR | PATH...)
audit-tools coordinate source --state DIR --request ID PATH...
audit-tools coordinate source --state DIR --request ID --paths [TEXT ...]
audit-tools coordinate source --state DIR --request ID SELECTOR [--context N] [-- PATH...]
audit-tools coordinate source --state DIR --request ID --query FILE
audit-tools coordinate status --state DIR
audit-tools coordinate progress --state DIR

preview shows scope candidates for user confirmation without dispatching.
serve keeps one manual coordinator open. Supply INPUT to start or omit to
resume. It returns new requests and compact progress immediately. Send one
JSON command per line on stdin with op claim, next, source, validate, submit,
answer, retry, progress or report. Only the trusted host sees this stream.
progress shows counts, pending questions and reservations without the ledger.
start creates DIR. Keep it private. INPUT is JSON with task, optional settings
and either files or repository and ref. Repository paths are relative to INPUT.
next prints the current JSON request. submit accepts a JSON reply with its
requestId and prints the next request or final report. Use separate readers.
--jobs N fills available reviewer slots, counting requests already outstanding.
Manual batches contain new requests and an outstanding list. Submit in any order.
Each request already contains compact evidence. Use view on a saved packet
to select delivered files or inclusive line ranges by index. --bytes limits
stdout to a UTF-8 page and reports the next byte offset on stderr.
read shows the whole private assignment. Sections are brief, source,
accounts and checklist. Use source:INDEX to revisit one file's delivered spans.
With --state, use --targets for candidate definitions, the same selectors
as source for more context or --validate to check a draft without submitting.
Use next --request to recover one reservation. Use source for private frozen
files within the same invocation. Assessors can expand only indexed files.
--paths lists all allowed paths or those containing any supplied literal
substring (case-sensitive). Use -- before terms starting with a hyphen.
Results contain paths or [prefix,[names...]]. Prepend the prefix to each name.
Use --symbol NAME or --callers NAME for indexed functions and calls.
--find TEXT searches literal text in all allowed files, even skipped paths.
Use --lines START[-END] or --enclosing LINE with exact paths. Lines start
at one. --context adds lines on each side. --query takes a JSON array of
selectors. Mix {paths:"term"} with selectors or exact filenames for
{paths,files}. Verify which definition each candidate call reaches.
answer records {requestId,answer} for an open question in questionsForUser.
retry reopens parked questions and coverage gaps for fresh review.
--worker runs a trusted Node script for each request and prints the report.
When reservations prevent a mode switch, submit and answer save progress
and print status. Finish outstanding replies before switching with next.
status prints the report without dispatching work. Inspect complete for gaps.`;

const selectors = ['paths', 'symbol', 'callers', 'find', 'lines', 'enclosing', 'query'];

async function sourceQueries(values, paths) {
  const selected = selectors.filter(key => values[key] !== undefined);
  if (!selected.length) {
    if (!paths.length || values.context !== undefined) throw new Error(usage);
    return paths;
  }
  const [key] = selected;
  const value = values[key];
  if (selected.length !== 1 || !value) throw new Error(usage);
  if (key === 'paths') {
    if (values.context !== undefined) throw new Error(usage);
    return (paths.length ? paths : ['']).map(text => ({ paths: text }));
  }
  if (key === 'query') {
    if (paths.length || values.context !== undefined) throw new Error(usage);
    const queries = JSON.parse(await readFile(value, 'utf8'));
    if (!Array.isArray(queries) || !queries.some(q => q && typeof q === 'object' && !Array.isArray(q))) {
      throw new Error('Expected a nonempty JSON array of source queries');
    }
    return queries;
  }
  let query;
  if (key === 'lines') {
    if (!paths.length || !/^[1-9]\d*(?:-[1-9]\d*)?$/.test(value)) throw new Error(usage);
    const [start, end] = value.split('-').map(Number);
    query = { start, end: end ?? start };
  } else if (key === 'enclosing') {
    if (!paths.length || !/^[1-9]\d*$/.test(value)) throw new Error(usage);
    query = { enclosing: Number(value) };
  } else query = { [key]: value };
  if (values.context !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(values.context)) throw new Error(usage);
    query = { ...query, context: Number(values.context) };
  }
  return paths.length ? paths.map(path => ({ ...query, path })) : [query];
}

function writePage(page) {
  process.stdout.write(page.data);
  if (page.next !== null) process.stderr.write('Continue with --offset ' + page.next + '\n');
}

async function readAssignment(values, positionals, tokens) {
  const [, path, ...paths] = positionals;
  const options = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (!path || new Set(options).size !== options.length ||
      options.some(key => ['worker', 'jobs', 'request'].includes(key))) throw new Error(usage);
  const packet = JSON.parse(await readFile(path, 'utf8'));
  if (values.state === undefined) {
    if (paths.length || options.some(key => !['bytes', 'offset', 'section'].includes(key)) ||
        (values.offset !== undefined && values.bytes === undefined)) throw new Error(usage);
    const text = createReviewer(packet).read(values.section);
    if (values.bytes === undefined) process.stdout.write(text);
    else writePage(textPage(text, values.bytes, values.offset));
    return;
  }
  if (!values.state.trim() || values.section !== undefined || values.bytes !== undefined || values.offset !== undefined ||
      ((values.targets || values.validate !== undefined) && (paths.length || options.length !== 2))) {
    throw new Error(usage);
  }
  const dir = resolve(values.state);
  verifyPacket(dir, packet);
  if (values.validate !== undefined) {
    const { openSession } = await import('./session.mjs');
    const session = await openSession(dir);
    const draft = JSON.parse(await readFile(values.validate, 'utf8'));
    return console.log(JSON.stringify(await session.reviewer(packet.requestId).inspect(draft)));
  }
  const reviewer = createReviewer(packet, queries => sourceFor(dir, packet.requestId, queries));
  process.stdout.write(values.targets ? await reviewer.targets() :
    await reviewer.source(await sourceQueries(values, paths)));
}

export async function coordinateCLI(args) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      state: { type: 'string' }, worker: { type: 'string' },
      jobs: { type: 'string' }, request: { type: 'string' },
      bytes: { type: 'string' }, offset: { type: 'string' },
      symbol: { type: 'string' }, callers: { type: 'string' }, find: { type: 'string' },
      lines: { type: 'string' }, enclosing: { type: 'string' }, context: { type: 'string' },
      query: { type: 'string' }, paths: { type: 'boolean' },
      targets: { type: 'boolean' }, validate: { type: 'string' }, section: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !args.length) return console.log(usage);
  const [action, path] = positionals;
  if (action === 'read') return readAssignment(values, positionals, tokens);
  if (values.targets || values.validate !== undefined || values.section !== undefined) throw new Error(usage);
  if (action !== 'source' && (values.context !== undefined ||
      selectors.some(key => values[key] !== undefined))) throw new Error(usage);
  if (action === 'view') {
    if (!path || Object.keys(values).some(key => !['bytes', 'offset'].includes(key)) ||
        (values.offset !== undefined && values.bytes === undefined)) throw new Error(usage);
    const packet = JSON.parse(await readFile(path, 'utf8'));
    const view = reviewerView(packet, positionals.slice(2));
    if (values.bytes === undefined) process.stdout.write(JSON.stringify(view) + '\n');
    else writePage(viewPage(view, values.bytes, values.offset));
    return;
  }
  if (values.bytes !== undefined || values.offset !== undefined) throw new Error(usage);
  const jobs = values.jobs === undefined ? undefined : Number(values.jobs);
  if (action === 'preview' ? Object.keys(values).length > 0 : !values.state?.trim()) throw new Error(usage);
  if ((jobs !== undefined && (!Number.isSafeInteger(jobs) || jobs < 1)) ||
      (['status', 'progress'].includes(action) && jobs !== undefined) ||
      (values.request !== undefined && (!['source', 'next'].includes(action) || jobs !== undefined ||
        values.worker !== undefined || !values.request.trim()))) throw new Error(usage);
  const dir = values.state && resolve(values.state);
  if (action === 'source') {
    const options = tokens.filter(token => token.kind === 'option').map(token => token.name);
    if (!values.request || new Set(options).size !== options.length) throw new Error(usage);
    const queries = await sourceQueries(values, positionals.slice(1));
    const files = sourceFor(dir, values.request, queries);
    process.stdout.write(JSON.stringify(sourceView(files)) + '\n');
    return;
  }
  const serving = action === 'serve';
  const takesFile = ['preview', 'start', 'submit', 'answer'].includes(action) || (serving && path !== undefined);
  if ((!takesFile && !['next', 'retry', 'status', 'progress', 'serve'].includes(action)) ||
      positionals.length !== (takesFile ? 2 : 1) ||
      (values.worker !== undefined && (!values.worker.trim() || ['status', 'progress', 'serve'].includes(action)))) {
    throw new Error(usage);
  }

  // Packet views and source lookups need neither parsers nor journal replay.
  const { openSession, preview } = await import('./session.mjs');
  const data = takesFile ? JSON.parse(await readFile(path, 'utf8')) : undefined;
  if (takesFile && (!data || typeof data !== 'object' || Array.isArray(data))) {
    throw new Error('Expected a JSON object in ' + path);
  }
  if (takesFile && ['start', 'preview', 'serve'].includes(action) &&
      typeof data.repository === 'string' && data.repository.trim()) {
    data.repository = resolve(dirname(path), data.repository);
  }
  if (action === 'preview') {
    process.stdout.write(JSON.stringify(await preview(data), null, 2) + '\n');
    return;
  }
  const session = await openSession(dir, action === 'start' || serving ? data : undefined);
  if (serving) {
    const { serve } = await import('./host.mjs');
    return serve(session, jobs ?? 1);
  }
  if (action === 'progress') return console.log(JSON.stringify(session.progress()));
  const recovered = action === 'submit' && session.submit(data);
  if (action === 'answer') session.answer(data);
  if (action === 'retry') session.retry();
  // A recorded reply or answer succeeds even when other reservations prevent switching modes.
  const blocked = (action === 'submit' || action === 'answer') &&
    session.outstanding().some(r => values.worker !== undefined || r.channel !== 'manual');
  let output;
  if (action === 'status' || blocked || (recovered && !values.worker) ||
      (action === 'answer' && !values.worker && jobs === undefined)) {
    output = session.report();
  } else if (values.worker) output = await session.run(nodeWorker(resolve(values.worker)), jobs);
  else if (values.request) {
    if (!session.outstanding().some(r => r.requestId === values.request)) throw new Error('Unknown reservation');
    output = session.next(values.request);
  } else {
    const batch = session.claim(jobs ?? 1);
    if (!batch.outstanding.length) output = session.report();
    else if (jobs !== undefined) output = batch;
    else output = batch.requests[0] ?? session.next(batch.outstanding[0].requestId);
  }
  const indent = output.requests || output.phase ? undefined : 2;
  process.stdout.write(JSON.stringify(output, null, indent) + '\n');
}
