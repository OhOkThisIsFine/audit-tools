import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freezeCases, validateCases } from './corpus.mjs';

const participant = fileURLToPath(new URL('./participant.mjs', import.meta.url));
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => createHash('sha256').update(value).digest('hex');

function checkDesign({ methods, repeats, settings }) {
  if (!count(repeats) || !repeats) throw new Error('Set a positive integer repeats');
  if (![settings?.model, settings?.tools, settings?.policy].every(nonempty)) {
    throw new Error('Describe the common model, tools and policy in settings');
  }
  if (!Array.isArray(methods) || methods.length < 2) throw new Error('Provide at least two methods');
  const seen = new Set();
  for (const method of methods) {
    if (!nonempty(method?.id) || !nonempty(method.version) || seen.has(method.id)) {
      throw new Error('Methods need distinct IDs and a version string');
    }
    seen.add(method.id);
    if (method.builtin !== undefined ? method.adapter !== undefined ||
        !['file-first', 'operation-first'].includes(method.builtin) : !nonempty(method.adapter)) {
      throw new Error('Choose one built-in or adapter for ' + method.id);
    }
  }
}

// Rotate the first participant both across cases and on each repetition.
function* schedule({ methods, cases, repeats }) {
  for (let index = 0; index < repeats; index++) {
    for (const [i, item] of cases.entries()) {
      for (let slot = 0; slot < methods.length; slot++) {
        const method = methods[(slot + i + index) % methods.length];
        yield { method, item, repeat: index + 1 };
      }
    }
  }
}

export const meters = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'toolCalls', 'retries', 'costUSD'];

function checkUsage(usage) {
  if (usage == null) return;
  if (typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Invalid usage object');
  for (const [name, value] of Object.entries(usage)) {
    if (!meters.includes(name) || (name === 'costUSD' ? !Number.isFinite(value) || value < 0 : !count(value))) {
      throw new Error('Invalid usage metric ' + name);
    }
  }
  if (usage.cachedInputTokens > usage.inputTokens) throw new Error('Cached tokens exceed input');
}

function checkAnswer({ findings, unresolved }, lines) {
  if (!Array.isArray(unresolved) || !unresolved.every(nonempty) || !Array.isArray(findings)) {
    throw new Error('Expected findings and unresolved arrays');
  }
  for (const finding of findings) {
    if (!nonempty(finding?.claim) || !Array.isArray(finding.evidence) || !finding.evidence.length) {
      throw new Error('Every finding needs a claim and evidence');
    }
    for (const ref of finding.evidence) {
      if (!count(ref?.line) || !ref.line || !lines.has(ref.path) || ref.line > lines.get(ref.path)) {
        throw new Error('Evidence outside the supplied snapshot');
      }
    }
  }
}

function lineCounts(cases) {
  return new Map(cases.map(item => [item.id, new Map(item.files.map(({ path, text }) =>
    [path, text.split(/\r\n|[\r\n\u2028\u2029]/).length]))]));
}

// Adapters are trusted executables. A fresh process and empty working directory
// separate sessions. The target is only supplied as data over standard input.
function invoke(args, input, lines) {
  const cwd = mkdtempSync(join(tmpdir(), 'audit-method-'));
  let usage = null;
  try {
    const child = spawnSync(process.execPath, args, {
      cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: Infinity, windowsHide: true,
    });
    if (child.error) throw child.error;
    const result = child.stdout.trim() ? JSON.parse(child.stdout) : {};
    checkUsage(result.usage);
    usage = result.usage ?? null;
    if (result.error !== undefined) throw new Error(String(result.error).trim() || 'Adapter failed');
    if (child.status !== 0) throw new Error('Adapter exited with ' + (child.signal ?? child.status));
    checkAnswer(result, lines);
    return { status: 'complete', findings: result.findings, unresolved: result.unresolved, usage };
  } catch (error) {
    return { status: 'failed', error: error.message, findings: [], unresolved: [], usage };
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

export async function runBenchmark(suite, baseDir) {
  checkDesign(suite);
  const { repeats, settings } = suite;
  const cases = await freezeCases(suite.cases, baseDir);
  const commands = new Map();
  const methods = suite.methods.map(({ id, version, builtin, adapter }) => {
    const args = builtin ? [participant, builtin] : [resolve(baseDir, adapter)];
    commands.set(id, args);
    const entry = builtin ? new URL('./methods.mjs', import.meta.url) : args[0];
    return { id, version, ...(builtin ? { builtin } : { adapter }), entryHash: hash(readFileSync(entry)) };
  });
  const lines = lineCounts(cases);
  const run = { format: 1, methods, repeats, settings, cases, attempts: [] };
  let previous, input;
  for (const { method, item, repeat } of schedule(run)) {
    // Send exactly the same bytes to each method without buffering the entire suite twice.
    if (item !== previous) {
      input = Buffer.from(JSON.stringify({ task: item.task, files: item.files, settings }));
      previous = item;
    }
    const start = performance.now();
    const answer = invoke(commands.get(method.id), input, lines.get(item.id));
    run.attempts.push({
      method: method.id, caseId: item.id, repeat, ...answer,
      elapsedMs: performance.now() - start,
    });
  }
  return { ...run, checksum: hash(JSON.stringify(run)) };
}

// Catch accidental edits, truncated runs and dropped failures before grading.
// The checksum is for reproducibility. It is not a signature.
export function validateRun(run) {
  const { checksum, ...payload } = run;
  if (run.format !== 1 || checksum !== hash(JSON.stringify(payload))) throw new Error('Invalid run checksum or format');
  checkDesign(run);
  validateCases(run.cases);
  const lines = lineCounts(run.cases);
  let i = 0;
  for (const { method, item, repeat } of schedule(run)) {
    const row = run.attempts[i++];
    if (row?.method !== method.id || row.caseId !== item.id || row.repeat !== repeat ||
        !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0 ||
        !['complete', 'failed'].includes(row.status)) throw new Error('Incorrect attempt schedule or status');
    checkUsage(row.usage);
    checkAnswer(row, lines.get(item.id));
    if (row.status === 'failed' && (!nonempty(row.error) || row.findings.length)) throw new Error('Invalid failed attempt');
  }
  if (i !== run.attempts.length) throw new Error('Unexpected additional attempts');
}
