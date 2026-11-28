import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  prepareDesignReviewRecon,
  renderConceptualPerspectivePrompt,
  renderConceptualReviewPrompt,
  renderContractReviewPrompt,
} from "../dist/audit/orchestrator/designReviewPrompt.js";
import { readAuditReviewBinding } from "../dist/audit/cli/auditReviewBindings.js";
import { materializeFanoutLanes } from "../dist/audit/cli/fanoutLanes.js";
import {
  AUDIT_GATE_SUBMISSION_SCOPE,
  CONCEPTUAL_PERSPECTIVE_LANE_PREFIX,
  GATE_LANES,
} from "../dist/audit/cli/laneSubmissions.js";
import { OUTSIDE_IN_PERSPECTIVE_NAME } from "../dist/shared/types/conceptualPerspective.js";

test("bound inventory gives contract, shallow and deep reviewers scope for units beyond the orientation", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-review-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const units = Array.from({ length: 42 }, (_, index) => {
    const unit_id = `unit-${index + 1}`;
    return { unit_id, files: [`src/${unit_id}.ts`], required_lenses: [] };
  });
  const lateIn = units[40];
  const lateOut = units[41];
  const reason = "Generated fixture is dependency context only";
  const bundle = {
    unit_manifest: { units },
    repo_manifest: { files: [...units.flatMap(unit => unit.files), "src/unassigned.ts"].map(path => ({ path })) },
    intent_checkpoint: { excluded_scope: [{ path: lateOut.files[0], reason }] },
  };
  const options = { max_units: 2 };
  const recon = prepareDesignReviewRecon(bundle, options);
  const generatedContext = recon.fileMap.contextFiles;
  const prompts = [
    [GATE_LANES.design_review_contract, renderContractReviewPrompt(bundle, options, recon)],
    [GATE_LANES.design_review_conceptual, renderConceptualReviewPrompt(bundle, options, recon)],
    [`${CONCEPTUAL_PERSPECTIVE_LANE_PREFIX}1`, renderConceptualPerspectivePrompt(
      bundle, { name: "Maintainer", lens: "Look for maintenance cost." }, 1, 2, options, recon,
    )],
    [`${CONCEPTUAL_PERSPECTIVE_LANE_PREFIX}2`, renderConceptualPerspectivePrompt(
      bundle, { name: OUTSIDE_IN_PERSPECTIVE_NAME, lens: "Evaluate alternatives." }, 2, 2, options, recon,
    )],
  ];
  const fanout = await materializeFanoutLanes({
    artifactsDir: join(root, "audit"),
    sourceRoot: root,
    runId: AUDIT_GATE_SUBMISSION_SCOPE,
    lanes: prompts.map(([id, promptText], index) => ({
      id, label: id, promptText, promptFilename: `${id}.md`, fileCount: units.length, riskScore: 1,
      generatedContext: index < 2 ? generatedContext : [recon.deepEvidence, ...generatedContext],
    })),
  });
  const inventoryPaths = new Set();
  for (const [index, lane] of fanout.lanes.entries()) {
    const inventoryPath = lane.generatedContextPaths.find(path => basename(path) === "design-review-file-inventory.json");
    assert.ok(inventoryPath);
    assert.ok(fanout.readPaths.includes(inventoryPath));
    inventoryPaths.add(inventoryPath);
    const inventoryBytes = await readFile(inventoryPath);
    const digest = createHash("sha256").update(inventoryBytes).digest("hex");
    const prompt = await readFile(lane.promptPath, "utf8");
    assert.match(prompt, /complete `unit_scope` map in the bound `design-review-file-inventory.json`/);
    assert.match(prompt, /Only units with `kind: in_scope` are primary finding targets/);
    assert.match(prompt, /Units with `kind: excluded` are dependency context only/);
    const binding = await readAuditReviewBinding(join(root, "audit"), lane.id);
    assert.ok(binding?.inputs.some(input => input.path === inventoryPath && input.sha256 === digest));
    assert.doesNotMatch(prompt, /- unit-(41|42) \[/);
    if (index < 2) {
      assert.match(prompt, /- unit-40 \[in scope\]/);
      assert.match(prompt, /\.\.\. and 2 more/);
    }
    if (index > 0) assert.match(prompt, /Roaming is a reading grant, not a reporting grant/);
    const inventory = JSON.parse(inventoryBytes.toString("utf8"));
    assert.equal(Object.keys(inventory.unit_scope).length, units.length);
    assert.deepEqual(inventory.unit_scope[lateIn.unit_id], { kind: "in_scope" });
    assert.deepEqual(inventory.unit_scope[lateOut.unit_id], { kind: "excluded", reason });
    assert.deepEqual(inventory.units, Object.fromEntries(units.map(unit => [unit.unit_id, unit.files])));
    assert.deepEqual(inventory.unassigned, ["src/unassigned.ts"]);
    assert.deepEqual(inventory.excluded, lateOut.files);
  }
  assert.equal(inventoryPaths.size, 1);
});
