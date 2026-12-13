import { createHash } from 'node:crypto';

// Project onto public fields before hashing. Different citation order, repeated
// lines and private adapter metadata must not create distinct blind claims.
function identify(digest, { claim, evidence }) {
  const sorted = evidence.map(({ path, line }) => ({ path, line }))
    .sort((a, b) => a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1);
  const citations = sorted.filter(({ path, line }, i) =>
    !i || path !== sorted[i - 1].path || line !== sorted[i - 1].line);
  const id = createHash('sha256').update(JSON.stringify([digest, claim, citations])).digest('hex');
  return { id, claim, evidence: citations };
}

// The judge sees each claim once. Only scoring retains which attempts made it.
function indexClaims(run) {
  const cases = new Map(run.cases.map(c => [c.id, { ...c, findings: new Map() }]));
  const attempts = run.attempts.map(attempt => {
    const entry = cases.get(attempt.caseId);
    const ids = new Set();
    if (attempt.status === 'complete') {
      for (const raw of attempt.findings) {
        const finding = identify(entry.digest, raw);
        entry.findings.set(finding.id, finding);
        ids.add(finding.id);
      }
    }
    return { caseId: attempt.caseId, ids };
  });
  return { cases, attempts };
}

const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** A content-ordered packet for an independent judge. No method or run labels. */
export function blind(run) {
  const { cases } = indexClaims(run);
  return {
    cases: Array.from(cases.values(), ({ digest, task, files, findings }) => ({
      id: digest, task,
      files: files.map(({ path, text }) => ({ path, text })),
      findings: [...findings.values()].sort(byId),
    })).sort(byId),
  };
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function validateKey(key, cases) {
  if (!Array.isArray(key) || key.length !== cases.size) throw new Error('Key must cover every case exactly once');
  const targets = new Map();
  for (const row of key) {
    if (!fields(row, ['caseId', 'digest', 'targets']) || !Array.isArray(row.targets)) {
      throw new Error('Expected caseId, digest and targets in each key row');
    }
    const entry = cases.get(row.caseId);
    if (!entry || entry.digest !== row.digest) throw new Error('Unknown case or stale digest: ' + row.caseId);
    if (targets.has(row.caseId)) throw new Error('Duplicate case in key: ' + row.caseId);
    const ids = new Set();
    for (const target of row.targets) {
      if (!fields(target, ['id', 'description']) || !nonempty(target.id) || !nonempty(target.description)) {
        throw new Error('Each target needs an id and description');
      }
      if (ids.has(target.id)) throw new Error('Duplicate target in case ' + row.caseId);
      ids.add(target.id);
    }
    targets.set(row.caseId, ids);
  }
  return targets;
}

function validateDecisions(decisions, cases, targets) {
  if (!Array.isArray(decisions)) throw new Error('Expected an array of decisions');
  const owners = new Map();
  for (const entry of cases.values()) {
    for (const id of entry.findings.keys()) owners.set(id, entry.id);
  }
  const judged = new Map();
  for (const row of decisions) {
    const id = row?.id;
    if (!owners.has(id)) throw new Error('Unknown or stale finding id: ' + id);
    if (judged.has(id)) throw new Error('Duplicate decision: ' + id);
    const known = targets.get(owners.get(id));
    if (fields(row, ['id', 'target'])) {
      if (!known.has(row.target)) throw new Error('Unknown target for finding ' + id);
    } else if (fields(row, ['id', 'additional'])) {
      if (!nonempty(row.additional) || known.has(row.additional)) throw new Error('Expected a new defect id');
    } else if (!fields(row, ['id', 'verdict']) || !['false-positive', 'pending'].includes(row.verdict)) {
      throw new Error('Invalid decision for finding ' + id);
    }
    judged.set(id, row);
  }
  return judged;
}

/** Only independent decisions earn credit. Every attempt faces the full key. */
export function grade(run, key, decisions = []) {
  const { cases, attempts } = indexClaims(run);
  const targets = validateKey(key, cases);
  const judged = validateDecisions(decisions, cases, targets);
  return attempts.map(({ caseId, ids }) => {
    const found = new Set();
    const additional = new Set();
    const falsePositives = [];
    const pending = [];
    for (const id of ids) {
      const decision = judged.get(id);
      if (decision?.target) found.add(decision.target);
      else if (decision?.additional) additional.add(decision.additional);
      else if (decision?.verdict === 'false-positive') falsePositives.push(id);
      else pending.push(id);
    }
    const missed = [...targets.get(caseId)].filter(id => !found.has(id));
    return { found: [...found], missed, falsePositives, pending, additional: [...additional] };
  });
}
