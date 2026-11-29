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
  assert.match(packet, /If deciding the claim itself needs missing evidence, mark that part inconclusive/);
});

test("supplemental coverage requires an inspected source observation, not runtime proof", async () => {
  const fullFile = await source("src/audit/orchestrator/fullFileReview.ts");
  assert.match(fullFile, /Scope the verdict to what the file owns/);
  assert.match(fullFile, /local clean verdict does not establish runtime activation or downstream execution/);
  assert.match(fullFile, /missing downstream evidence is necessary to decide the scoped claim, report the part as inconclusive/);
  assert.match(fullFile, /If you cannot read a file, omit its inspected_sources entry and submit its part as inconclusive/);
  assert.match(fullFile, /declared\.has\(ref\.path\) && \(ref\.start_line !== undefined \|\| emptyPaths\.has\(ref\.path\)\)/);
});
