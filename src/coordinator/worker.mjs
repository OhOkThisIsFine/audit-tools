import { spawnSync } from 'node:child_process';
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

// The operator supplies a trusted entry point. Only the request crosses stdin.
// Each invocation gets a fresh process and working directory, as in the benchmark.
export function nodeWorker(entry) {
  const script = entry instanceof URL ? fileURLToPath(entry) : resolve(entry);
  const worker = async (request, onSpawn = undefined) => {
    let usage, cwd, envelope;
    try {
      cwd = mkdtempSync(join(tmpdir(), 'review-worker-'));
      const child = spawnSync(process.execPath, [script], {
        cwd, input: JSON.stringify(request), encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: Infinity, windowsHide: true,
      });
      if (child.pid) onSpawn?.();
      if (child.error) throw child.error;
      const result = child.stdout.trim() ? JSON.parse(child.stdout) : null;
      if (isEnvelope(result)) envelope = result;
      const reply = envelope ? envelope.reply : result;
      validateUsage(reply?.usage);
      usage = reply?.usage;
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
