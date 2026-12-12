import assert from "node:assert/strict";
import test from "node:test";
import { runExperiment } from "../scripts/review-experiment.mjs";
import { scoreExperiment } from "../scripts/score-experiment.mjs";

const fixture = {
  operation: "Return the argument",
  contract: "Preserve the supplied number.",
  entry: "value.js",
  sources: {
    "value.js": "export function value(n) { return 1; }\n",
    "value.test.js": "assert.equal(value(1), 1);\n",
  },
};

async function trial(input = fixture) {
  const { baseline, shared } = await runExperiment(input);
  const attempts = [...baseline.pending, ...shared.pending].map(packet => ({
    packet_id: packet.packet_id,
    answers: packet.assignments.map(({ assignment_id, part_ids, lens }) => ({
      assignment_id,
      parts: part_ids.map(part_id => lens === "behavior" ? {
        part_id, outcome: "findings", reason: "Returns 1 for every argument.",
        consequence: "Other values are lost.", next_step: "Return n.",
        source_refs: [{ path: "value.js", start_line: 1 }],
      } : {
        part_id, outcome: "inconclusive", reason: "Test selection is unknown.", source_refs: [],
      }),
    })),
    usage: { input_tokens: 15, output_tokens: 8 },
  }));
  delete attempts[0].usage;
  return { attempts, sharedTests: shared.pending[0].assignments.find(a => a.lens === "tests").question_id };
}

function keyFor({ case_id, claims }) {
  return {
    case_id,
    targets: [{ id: "constant", lens: "behavior" }, { id: "missing-control", lens: "tests" }],
    judgments: [{ claim_id: claims[0].claim_id, verdict: "matched", target_ids: ["constant"],
      reason: "The constant fails for input 2." }],
  };
}

test("identical claims are judged once without revealing the arm and credited in both arms", async () => {
  const { attempts, sharedTests } = await trial();
  const sheet = await scoreExperiment(fixture, attempts);
  assert.equal(sheet.claims.length, 1);
  assert.equal(sheet.claims[0].lens, "behavior");
  assert.doesNotMatch(JSON.stringify(sheet), /baseline|shared|assignment_id|packet_id|input_tokens/);
  assert.deepEqual(await scoreExperiment(fixture, [...attempts].reverse()), sheet);
  const result = await scoreExperiment(fixture, attempts, keyFor(sheet));
  for (const arm of [result.baseline, result.shared]) {
    assert.deepEqual(arm.matched, ["constant"]);
    assert.deepEqual(arm.missed, ["missing-control"]);
    assert.deepEqual(arm.inconclusive, [sharedTests]);
  }
  assert.equal(result.baseline.usage, null);
  assert.deepEqual(result.shared.usage, { input_tokens: 15, output_tokens: 8 });
});

test("grading refuses incomplete logs, stale fixtures and misbound judgments", async () => {
  const { attempts } = await trial();
  await assert.rejects(scoreExperiment(fixture, attempts.slice(1)));
  const key = keyFor(await scoreExperiment(fixture, attempts));
  const changed = { ...fixture, sources: { ...fixture.sources, "value.js": "export const value = () => 1;" } };
  await assert.rejects(scoreExperiment(changed, (await trial(changed)).attempts, key));
  for (const mutate of [
    k => k.judgments.pop(),
    k => k.judgments.push(k.judgments[0]),
    k => k.targets.push(k.targets[0]),
    k => { k.judgments[0].claim_id = "unknown"; },
    k => { k.judgments[0].target_ids = ["unknown"]; },
    k => { k.judgments[0].target_ids = ["missing-control"]; },
    k => { k.judgments[0].verdict = "false_positive"; },
  ]) {
    const invalid = structuredClone(key);
    mutate(invalid);
    await assert.rejects(scoreExperiment(fixture, attempts, invalid), String(mutate));
  }
});

test("a valid different issue never earns credit for an expected defect", async () => {
  const { attempts } = await trial();
  const sheet = await scoreExperiment(fixture, attempts);
  const key = keyFor(sheet);
  key.targets = [{ id: "different-defect", lens: "behavior" }];
  key.judgments[0].verdict = "additional";
  key.judgments[0].target_ids = [];
  const result = await scoreExperiment(fixture, attempts, key);
  for (const arm of [result.baseline, result.shared]) {
    assert.deepEqual(arm.matched, []);
    assert.deepEqual(arm.missed, ["different-defect"]);
    assert.deepEqual(arm.additional, [sheet.claims[0].claim_id]);
  }
});
