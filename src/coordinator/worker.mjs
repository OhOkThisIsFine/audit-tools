import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { meters } from '../benchmark.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isEnvelope = value => record(value) && (Object.hasOwn(value, 'receipt') || Object.hasOwn(value, 'reply'));
const valid = (name, value) => value >= 0 &&
  (name === 'costUSD' ? Number.isFinite(value) : Number.isSafeInteger(value));

export function validateUsage(usage) {
  if (usage == null) return;
  if (!record(usage)) throw new Error('Invalid usage object');
  for (const [name, value] of Object.entries(usage)) {
    if (!meters.includes(name) || !valid(name, value)) throw new Error('Invalid usage metric ' + name);
  }
  if (usage.cachedInputTokens > usage.inputTokens) throw new Error('Cached tokens exceed input');
}

function totals(calls) {
  const usage = {}, measured = {}, missing = {};
  for (const key of meters) {
    let sum = 0, observed = 0;
    for (const call of calls) {
      const value = call.usage?.[key];
      if (value === undefined) continue;
      sum += value;
      if (!valid(key, sum)) throw new Error('Usage overflow for ' + key);
      observed++;
    }
    if (observed) measured[key] = sum;
    if (observed < calls.length) missing[key] = calls.length - observed;
    else if (observed) usage[key] = sum;
  }
  return { usage, measured, missing };
}

// Failed attempts and retries remain in the denominator, including unmetered ones.
export function usageSummary(calls) {
  const phases = new Map();
  for (const call of calls) {
    if (typeof call.phase !== 'string' || !call.phase.trim()) throw new Error('Missing call phase');
    validateUsage(call.usage);
    if (!phases.has(call.phase)) phases.set(call.phase, []);
    phases.get(call.phase).push(call);
  }
  const byPhase = Object.fromEntries(Array.from(phases, ([phase, group]) =>
    [phase, { calls: group.length, ...totals(group) }]));
  return { ...totals(calls), byPhase };
}

const subprocesses = new WeakSet();
export const isNodeWorker = worker => subprocesses.has(worker);

function invoke(script, cwd, request, onSpawn, lookup) {
  const input = JSON.stringify(request);
  const child = spawn(process.execPath, [script], {
    cwd, windowsHide: true,
    stdio: lookup ? ['pipe', 'pipe', 'ignore', 'ipc'] : ['pipe', 'pipe', 'ignore'],
  });
  return new Promise(resolve => {
    let stdout = '', error;
    const failed = reason => { error ??= reason; };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.once('close', (status, signal) => resolve({ stdout, error, status, signal }));
    function respond(message) {
      const { id, paths } = message ?? {};
      let response;
      try {
        const files = Object.hasOwn(message ?? {}, 'draft')
          ? lookup.validate(message.draft, message.preview === true) : lookup(paths);
        response = { id, files };
      }
      catch (err) { response = { id, error: err.message }; }
      child.send(response, err => { if (err) failed(err); });
    }
    if (lookup) child.on('message', respond);
    try { if (child.pid) onSpawn?.(); }
    catch (err) { failed(err); child.kill(); }
    child.stdin.end(input);
  });
}

// The operator supplies a trusted entry point. Only the request crosses stdin.
// Each invocation gets a fresh process and working directory, as in the benchmark.
export function nodeWorker(entry) {
  const script = entry instanceof URL ? fileURLToPath(entry) : resolve(entry);
  const worker = async (request, onSpawn = undefined, lookup = undefined) => {
    let usage, cwd, envelope;
    try {
      cwd = mkdtempSync(join(tmpdir(), 'review-worker-'));
      const child = await invoke(script, cwd, request, onSpawn, lookup);
      const result = child.stdout.trim() ? JSON.parse(child.stdout) : null;
      if (isEnvelope(result)) envelope = result;
      const reply = envelope ? envelope.reply : result;
      validateUsage(reply?.usage);
      usage = reply?.usage;
      if (child.error) throw child.error;
      if (envelope && child.status === 0) return envelope;
      if (reply?.error !== undefined) throw new Error(String(reply.error ?? '').trim() || 'Worker failed');
      if (child.status !== 0) throw new Error('Worker exited with ' + (child.signal ?? child.status));
      if (!record(reply) || !Object.keys(reply).some(key => key !== 'usage')) {
        throw new Error('Expected a worker response object');
      }
      return reply;
    } catch (error) {
      const reply = { error: error.message, ...(usage == null ? {} : { usage }) };
      return envelope ? { ...envelope, reply } : reply;
    } finally {
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    }
  };
  subprocesses.add(worker);
  return worker;
}
