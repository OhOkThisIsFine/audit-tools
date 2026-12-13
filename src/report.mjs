import { meters, validateRun } from './benchmark.mjs';
import { grade } from './judge.mjs';

const ratio = (n, denominator) => n == null || !denominator ? null : n / denominator;

// Sum like-for-like measurements only. A partial bill can look cheaper than
// the real one, especially if the missing usage came from a failed run.
function summarize(rows) {
  const sum = value => rows.reduce((total, row) => total + value(row), 0);
  const found = sum(row => row.found.length);
  const missed = sum(row => row.missed.length);
  const additional = sum(row => row.additional.length);
  const confirmed = found + additional;
  const falsePositives = sum(row => row.falsePositives.length);
  const pending = sum(row => row.pending.length);
  const usage = {};
  const measured = {};
  for (const name of meters) {
    measured[name] = sum(row => Number(row.usage?.[name] != null));
    usage[name] = measured[name] === rows.length ? sum(row => row.usage[name]) : null;
  }
  const tokens = usage.inputTokens == null || usage.outputTokens == null
    ? null : usage.inputTokens + usage.outputTokens;
  return {
    attempts: rows.length,
    failed: sum(row => Number(row.status === 'failed')),
    unresolved: sum(row => Number(row.unresolved.length > 0)),
    found, missed, additional, falsePositives, pending,
    controlFalsePositives: sum(row => row.found.length || row.missed.length ? 0 : row.falsePositives.length),
    knownRecall: ratio(found, found + missed),
    judgedPrecision: ratio(confirmed, confirmed + falsePositives),
    elapsedMs: sum(row => row.elapsedMs),
    usage, measured, tokens,
    tokensPerConfirmed: ratio(tokens, confirmed),
    costUSDPerConfirmed: ratio(usage.costUSD, confirmed),
  };
}

/** Score the saved attempts without invoking the methods or reopening repositories. */
export function report(run, key, decisions = []) {
  validateRun(run);
  const grades = grade(run, key, decisions);
  const cases = new Map(run.cases.map(item => [item.id, item]));
  const targets = new Map(key.map(entry => [entry.caseId, entry.targets]));
  const pairs = [];
  const groups = new Map();
  let incomplete = false;
  let outcomes;
  for (const [i, attempt] of run.attempts.entries()) {
    const { caseId, method, repeat, status, unresolved, elapsedMs, usage, error } = attempt;
    const { split } = cases.get(caseId);
    const row = { method, status, error, unresolved, ...grades[i], elapsedMs, usage };
    if (status === 'failed' || row.pending.length) incomplete = true;
    // validateRun guarantees one contiguous group per case and repetition.
    if (i % run.methods.length === 0) {
      const entries = targets.get(caseId).map(({ id }) => ({ id, foundBy: [], missedBy: [] }));
      outcomes = new Map(entries.map(entry => [entry.id, entry]));
      pairs.push({ caseId, split, repeat, results: [], targets: entries });
    }
    for (const target of row.found) outcomes.get(target).foundBy.push(method);
    for (const target of row.missed) outcomes.get(target).missedBy.push(method);
    pairs.at(-1).results.push(row);
    const id = JSON.stringify([split, method]);
    if (!groups.has(id)) groups.set(id, { split, method, trials: new Map() });
    const { trials } = groups.get(id);
    if (!trials.has(repeat)) trials.set(repeat, []);
    trials.get(repeat).push(row);
  }
  const summary = Array.from(groups.values(), ({ split, method, trials }) => ({
    split, method,
    ...summarize([...trials.values()].flat()),
    byRepeat: Array.from(trials, ([repeat, rows]) => ({ repeat, ...summarize(rows) })),
  }));
  return {
    checksum: run.checksum, settings: run.settings, methods: run.methods,
    cases: run.cases.map(({ id, split, digest, commit, excluded }) => ({ id, split, digest, commit, excluded })),
    incomplete, summary, pairs,
  };
}
