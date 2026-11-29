import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = path => readFile(new URL("../" + path, import.meta.url), "utf8");

test("issued review distinguishes source-answerable cues from missing required evidence", async () => {
  const handoff = await source("src/audit/cli/dispatch/hostHandoff.ts");
  const packet = handoff.slice(handoff.indexOf('"# Review one issued question"'),
    handoff.indexOf('"The rest of this file is the JSON assignment envelope'));
  assert.match(packet, /justified complexity cue or a disproven relationship/);
  assert.match(packet, /missing or renamed test alone does not make an otherwise source-answerable claim inconclusive/);
  assert.match(packet, /external consumer usage in limitations when separate from the scoped claim/);
  assert.match(packet, /supporting citations within authorized_scope and the frozen source inventory/);
  assert.match(packet, /cite other authorized files without declaring them inspected/);
  assert.match(packet, /Part and finding observation_ids refer to local answer.observations/);
  assert.match(packet, /an issued evidence ID is not required for a source-only local observation/);
  assert.match(packet, /must exist inside that bundle, not in answer.observations/);
  assert.match(packet, /If deciding the claim itself needs missing evidence, mark that part inconclusive/);
});

test("supplemental coverage requires an inspected source observation, not runtime proof", async () => {
  const fullFile = await source("src/audit/orchestrator/fullFileReview.ts");
  assert.match(fullFile, /Scope the verdict to what the file owns/);
  assert.match(fullFile, /local clean verdict does not establish runtime activation or downstream execution/);
  assert.match(fullFile, /missing downstream evidence is necessary to decide the scoped claim, report the part as inconclusive/);
  assert.match(fullFile, /Only files assigned to this static inspection belong in inspected_sources/);
  assert.match(fullFile, /Each declared file needs a line-anchored source-confirmed observation in its own part/);
  assert.match(fullFile, /outside the assigned file list as supporting citations in source_refs/);
  assert.match(fullFile, /If you cannot read a file, omit its inspected_sources entry and submit its part as inconclusive/);
  assert.match(fullFile, /declared\.has\(ref\.path\) && \(ref\.start_line !== undefined \|\| emptyPaths\.has\(ref\.path\)\)/);
});

test("full-file packets never use custom lenses and preserve the built-in fallback", async () => {
  const { admittedFileCoverage, extendFullFileReview } = await import("../dist/audit/orchestrator/fullFileReview.js");
  const paths = ["src/one.ts", "src/two.ts"];
  const hashes = new Map(paths.map(path => [path, "a".repeat(64)]));
  const lens_decisions = [
    { lens: "custom:ownership", decision: "selected" },
    { lens: "custom:undefined", decision: "not_applicable" },
    { lens: "behavior", decision: "not_applicable" },
    { lens: "architecture", decision: "excluded" },
  ];
  const base = {
    schema_version: "audit-tools/question-review/v1", snapshot_id: "snapshot", lens_decisions,
    questions: [{ question_id: "native-ownership", lens: "custom:ownership" }], inventory: [],
  };
  const empty = new Set();
  assert.equal(extendFullFileReview(base, paths, hashes, [], empty), base);
  assert.deepEqual(admittedFileCoverage(paths, [], empty).gaps, paths);
  const mixed = { ...base, lens_decisions: [...lens_decisions, { lens: "tests", decision: "selected" }] };
  const extended = extendFullFileReview(mixed, paths, hashes, [], empty);
  assert.equal(extended.questions[0], base.questions[0]);
  assert.deepEqual(extended.questions.slice(1).map(q => q.lens), ["tests"]);
  assert.deepEqual(extended.lens_decisions, mixed.lens_decisions);

  const noSubject = { ...base, questions: [], lens_decisions: lens_decisions.slice(1) };
  const fallback = extendFullFileReview(noSubject, paths, hashes, [], empty);
  assert.deepEqual(fallback.questions.map(q => q.lens), ["behavior"]);
  assert.equal(fallback.lens_decisions.find(row => row.lens === "behavior").decision, "selected");
  assert.equal(fallback.lens_decisions.find(row => row.lens === "custom:undefined").decision, "not_applicable");
  const customOnly = { ...noSubject, lens_decisions: noSubject.lens_decisions.map(row =>
    row.lens.startsWith("custom:") ? row : { ...row, decision: "excluded" }) };
  assert.equal(extendFullFileReview(customOnly, paths, hashes, [], empty), customOnly);
  assert.equal(extendFullFileReview(noSubject, [], hashes, [], empty), noSubject);
});

test("custom-only ordinary scope still permits separate deep design findings", async () => {
  const { renderContractReviewPrompt, renderConceptualReviewPrompt, renderConceptualPerspectivePrompt,
    renderConceptualJudgePrompt, selectPerspectives } = await import("../dist/audit/orchestrator/designReviewPrompt.js");
  const render = options => [
    renderContractReviewPrompt({}, options),
    renderConceptualReviewPrompt({}, options),
    renderConceptualPerspectivePrompt({}, selectPerspectives()[0], 0, 2, options),
    renderConceptualPerspectivePrompt({}, selectPerspectives().find(row => row.name === "Novelty-seeker"), 1, 2, options),
    renderConceptualJudgePrompt({}, [], "test-round", options),
  ];
  for (const prompt of render({ lenses: ["custom:ownership"] })) {
    assert.match(prompt, /handled by the native question workflow/);
    assert.match(prompt, /does not establish ordinary question coverage/);
    assert.match(prompt, /Question lenses for this review: architecture\./);
    assert.match(prompt, /"lens": "architecture"/);
    assert.doesNotMatch(prompt, /custom:ownership|Return an empty findings array/);
  }
  for (const prompt of render({ lenses: [] })) {
    assert.match(prompt, /Return an empty findings array/);
    assert.match(prompt, /"findings":\[\]/);
    assert.doesNotMatch(prompt, /"lens":/);
  }
  for (const prompt of render({ lenses: ["custom:ownership", "behavior"] })) {
    assert.match(prompt, /Question lenses for this review: behavior\./);
    assert.match(prompt, /"lens": "behavior"/);
    assert.doesNotMatch(prompt, /custom:ownership/);
  }
});
