// sites-pinned: tests/score-experiment.test.mjs
// Keep the answer key outside both review arms. Only a human or an independent
// reviewer can decide whether a source-backed claim identifies a known issue.
import { resolve } from "node:path";
import { z } from "zod";
import { compareCodeUnits, contentSha256, readJsonFile } from "audit-tools/shared";
import { runExperiment } from "./review-experiment.mjs";

const id = z.string().trim().min(1);
const keySchema = z.strictObject({
  case_id: id,
  targets: z.array(z.strictObject({ id, lens: z.enum(["behavior", "tests"]) })),
  judgments: z.array(z.strictObject({
    claim_id: id, reason: id, target_ids: z.array(id),
    verdict: z.enum(["matched", "additional", "false_positive", "disputed"]),
  })),
});

function unique(rows, field) {
  const index = new Map(rows.map(row => [row[field], row]));
  if (index.size !== rows.length) throw new Error("Duplicate " + field);
  return index;
}

function validateKey(input, caseId, claims) {
  const key = keySchema.parse(input);
  if (key.case_id !== caseId) throw new Error("Answer key belongs to another case");
  const targets = unique(key.targets, "id");
  const judgments = unique(key.judgments, "claim_id");
  if (judgments.size !== claims.size) throw new Error("Judge every distinct claim exactly once");
  for (const [claimId, { target_ids, verdict }] of judgments) {
    const claim = claims.get(claimId);
    if (!claim) throw new Error("Unknown claim: " + claimId);
    if ((verdict === "matched") !== Boolean(target_ids.length) || new Set(target_ids).size !== target_ids.length) {
      throw new Error("Only matches require distinct target IDs");
    }
    for (const target of target_ids) {
      if (targets.get(target)?.lens !== claim.lens) throw new Error("Unknown or wrong-lens target: " + target);
    }
  }
  return { targets, judgments };
}

export async function scoreExperiment(fixture, attempts, key) {
  const { baseline, shared } = await runExperiment(fixture, attempts);
  if (baseline.pending.length || shared.pending.length) throw new Error("Finish both arms before grading");
  const case_id = contentSha256(fixture);
  const claims = new Map();
  function indexArm(arm) {
    const claimIds = [];
    const inconclusive = [];
    for (const { lens, question_id, revision_id, parts } of arm.accepted) {
      if (parts.some(p => p.outcome === "inconclusive")) inconclusive.push(question_id);
      for (const part of parts) {
        if (part.outcome !== "findings") continue;
        const claim_id = contentSha256({ case_id, lens, question_id, revision_id, part });
        claims.set(claim_id, { claim_id, lens, ...part });
        claimIds.push(claim_id);
      }
    }
    return { claimIds, inconclusive, usage: arm.usage };
  }
  const separate = indexArm(baseline);
  const paired = indexArm(shared);
  if (key === undefined) {
    return { case_id, claims: [...claims.keys()].sort(compareCodeUnits).map(k => claims.get(k)) };
  }

  const { targets, judgments } = validateKey(key, case_id, claims);
  function score({ claimIds, inconclusive, usage }) {
    const matched = new Set();
    const other = { additional: [], false_positive: [], disputed: [] };
    for (const claimId of claimIds) {
      const { verdict, target_ids } = judgments.get(claimId);
      if (verdict === "matched") {
        for (const target of target_ids) matched.add(target);
      } else {
        other[verdict].push(claimId);
      }
    }
    return {
      matched: [...matched].sort(compareCodeUnits),
      missed: [...targets.keys()].filter(k => !matched.has(k)).sort(compareCodeUnits),
      ...other, inconclusive, usage,
    };
  }
  return { case_id, baseline: score(separate), shared: score(paired) };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 3) {
    throw new Error("Usage: node scripts/score-experiment.mjs fixture.json attempts.json [key.json]");
  }
  const [fixture, attempts, key] = await Promise.all(args.map(path => readJsonFile(path)));
  console.log(JSON.stringify(await scoreExperiment(fixture, attempts, key), null, 2));
}
