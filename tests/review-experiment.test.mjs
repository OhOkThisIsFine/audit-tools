import assert from "node:assert/strict";
import test from "node:test";
import { runExperiment } from "../scripts/review-experiment.mjs";

const fixture = {
  operation: "Get value",
  contract: "Return the stored number unchanged.",
  entry: "entry.js",
  sources: {
    "entry.js": "export function getValue(n) { return n; }\n",
    "entry.test.js": "assert.equal(getValue(17), 17);\n",
  },
};

function clean({ assignment_id, part_ids, lens }) {
  return {
    assignment_id,
    parts: part_ids.map(part_id => ({
      part_id, outcome: "clean", reason: "The stored number survives unchanged.",
      source_refs: [{ path: lens === "tests" ? "entry.test.js" : "entry.js", start_line: 1 }],
    })),
  };
}

function attempt(packet, answers = packet.assignments.map(clean)) {
  return { packet_id: packet.packet_id, answers, usage: { input_tokens: 93, output_tokens: 27 } };
}

test("both arms ask the same questions in isolated packets with each source offered once", async () => {
  const { baseline, shared } = await runExperiment(fixture);
  assert.deepEqual(baseline.pending.map(p => p.assignments.length), [1, 1]);
  assert.deepEqual(shared.pending.map(p => p.assignments.length), [2]);
  const packets = [...baseline.pending, ...shared.pending];
  assert.equal(new Set(packets.map(p => p.packet_id)).size, 3);
  assert.equal(new Set(packets.flatMap(p => p.assignments.map(a => a.assignment_id))).size, 4);
  for (const { prompt } of packets) {
    for (const source of Object.values(fixture.sources)) assert.equal(prompt.split(source.trim()).length, 2);
  }
  const questions = arm => arm.pending.flatMap(p => p.assignments)
    .map(({ question_id, revision_id, lens, part_ids }) => ({ question_id, revision_id, lens, part_ids }))
    .sort((a, b) => a.lens.localeCompare(b.lens));
  assert.deepEqual(questions(baseline), questions(shared));
  assert.deepEqual(questions(shared).map(q => q.lens), ["behavior", "tests"]);
  const result = await runExperiment(fixture, packets.reverse().map(packet =>
    attempt(packet, packet.assignments.map(clean).reverse())));
  for (const arm of [result.baseline, result.shared]) {
    assert.deepEqual(arm.pending, []);
    assert.equal(arm.accepted.length, 2);
    assert.deepEqual(arm.errors, []);
  }
  assert.deepEqual(result.baseline.usage, { input_tokens: 186, output_tokens: 54 });
  assert.deepEqual(result.shared.usage, { input_tokens: 93, output_tokens: 27 });
});

test("only the outstanding assignment is retried and both attempts count", async () => {
  const { shared } = await runExperiment(fixture);
  const [packet] = shared.pending;
  const [first, second] = packet.assignments;
  const partial = attempt(packet, [clean(first)]);
  const { shared: progress } = await runExperiment(fixture, [partial]);
  assert.deepEqual(progress.accepted.map(a => a.question_id), [first.question_id]);
  const [retry] = progress.pending;
  assert.notEqual(retry.packet_id, packet.packet_id);
  assert.notEqual(retry.assignments[0].assignment_id, second.assignment_id);
  const stale = await runExperiment(fixture, [partial, attempt(retry, [clean(second)])]);
  assert.equal(stale.shared.accepted.length, 1);
  assert.equal(stale.shared.pending.length, 1);
  assert.deepEqual(retry.assignments.map(a => a.question_id), [second.question_id]);
  const last = attempt(retry);
  const result = await runExperiment(fixture, [partial, last]);
  assert.equal(result.shared.accepted.length, 2);
  assert.deepEqual(result.shared.pending, []);
  assert.deepEqual(result.shared.usage, { input_tokens: 186, output_tokens: 54 });
  delete partial.usage;
  assert.equal((await runExperiment(fixture, [partial, last])).shared.usage, null);
});

test("stale, unknown and repeated packet IDs cannot be used to submit answers or double-count usage", async () => {
  const { shared } = await runExperiment(fixture);
  const submission = attempt(shared.pending[0]);
  await assert.rejects(runExperiment(fixture, [submission, submission]));
  await assert.rejects(runExperiment(fixture, [{ ...submission, packet_id: "foreign" }]));
  const changed = { ...fixture, sources: { ...fixture.sources, "entry.js": "export const getValue = () => 0;" } };
  await assert.rejects(runExperiment(changed, [submission]));
});

test("an invalid answer cannot invalidate its sibling or complete the pair", async () => {
  const { baseline, shared } = await runExperiment(fixture);
  const [packet] = shared.pending;
  const [first, second] = packet.assignments;
  for (const bad of [
    [{ assignment_id: first.assignment_id, parts: [] }],
    [{ assignment_id: first.assignment_id, parts: [...clean(first).parts, ...clean(first).parts] }],
    [clean(first), clean(first)],
    [clean(baseline.pending.flatMap(p => p.assignments).find(a => a.lens === first.lens))],
    ...[{ path: "outside.js", start_line: 1 }, { path: "entry.js", start_line: 2 }].map(ref => {
      const answer = clean(first);
      answer.parts[0].source_refs = [ref];
      return [answer];
    }),
  ]) {
    const result = await runExperiment(fixture, [attempt(packet, [...bad, clean(second)])]);
    assert.deepEqual(result.shared.accepted.map(a => a.question_id), [second.question_id]);
    assert.deepEqual(result.shared.pending.flatMap(p => p.assignments.map(a => a.question_id)), [first.question_id]);
    assert.equal(result.baseline.accepted.length, 0);
    assert.ok(result.shared.errors.length > 0);
  }
});

test("inconclusive answers remain explicit without fabricated evidence", async () => {
  const { shared } = await runExperiment(fixture);
  const [packet] = shared.pending;
  const answers = packet.assignments.map(clean);
  const part = answers[0].parts[0];
  Object.assign(part, { outcome: "inconclusive", reason: "External callers are unavailable.", source_refs: [] });
  const result = await runExperiment(fixture, [attempt(packet, answers)]);
  assert.deepEqual(result.shared.accepted.map(a => a.outcome).sort(), ["clean", "inconclusive"]);
});

test("a finding needs a consequence and next step, including after a failed host call", async () => {
  const [packet] = (await runExperiment(fixture)).baseline.pending;
  const failed = attempt(packet, []);
  const [second] = (await runExperiment(fixture, [failed])).baseline.pending
    .filter(p => p.assignments[0].question_id === packet.assignments[0].question_id);
  const claim = clean(second.assignments[0]);
  Object.assign(claim.parts[0], { outcome: "findings", reason: "A regression can escape the fixture." });
  const incomplete = attempt(second, [claim]);
  const progress = await runExperiment(fixture, [failed, incomplete]);
  assert.equal(progress.baseline.accepted.length, 0);
  const retry = progress.baseline.pending.find(p => p.assignments[0].question_id === packet.assignments[0].question_id);
  const revised = structuredClone(claim);
  revised.assignment_id = retry.assignments[0].assignment_id;
  Object.assign(revised.parts[0], { consequence: "An incorrect constant passes.", next_step: "Test a second value." });
  const result = await runExperiment(fixture, [failed, incomplete, attempt(retry, [revised])]);
  assert.equal(result.baseline.accepted[0].outcome, "findings");
  assert.deepEqual(result.baseline.usage, { input_tokens: 279, output_tokens: 81 });
  assert.equal(result.baseline.pending.length, 1);
});
