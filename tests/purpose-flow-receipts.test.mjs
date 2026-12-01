import assert from "node:assert/strict";
import test from "node:test";
import {
  PurposeTraceSchema, purposeObligations, purposeTraceCoverage, validatePurposeTraces,
} from "../dist/audit/orchestrator/purposeFlowCoverage.js";

const path = "checkout.ts";
const region = line => ({ path, start_line: line, end_line: line });
const node = (id, kind, line) => ({ id, kind, purpose: id, regions: [region(line)] });
const edge = (from, to) => ({ from, to, when: "applicable choice" });
const map = {
  goal: "Post or decline an order",
  nodes: [
    node("entry", "start", 1), node("check", "decision", 2),
    node("post", "outcome", 3), node("decline", "outcome", 4), node("history", "step", 5),
  ],
  edges: [edge("entry", "check"), edge("check", "post"), edge("check", "decline")],
  critical_traces: [
    { flow_id: "checkout", paths: [["entry", "check", "post"], ["entry", "check", "decline"]] },
    { flow_id: "resume", paths: [], uncertainty: "No resume trigger found in admitted source." },
  ],
};
const tasks = purposeObligations(map, [
  { id: "checkout", name: "Checkout" },
  { id: "resume", name: "Resume" },
]);
const inspected = [{ path, start_line: 1, end_line: 5 }];
const citation = (id, line) => [id, path, line, line];
const flow = {
  id: "flow:checkout", status: "checked", outcome: "A submitted order posts or is declined.",
  evidence: [citation("entry", 1), citation("check", 2), citation("post", 3), citation("decline", 4)],
  path_receipts: [
    [0, "An eligible order posts once.", [citation(0, 1), citation(1, 3)]],
    [1, "An ineligible order returns a decline.", [citation(0, 1), citation(1, 4)]],
  ],
};

test("node union cannot stand in for issued paths or their transitions", () => {
  const validate = trace => validatePurposeTraces(tasks, [PurposeTraceSchema.parse(trace)], inspected);
  assert.doesNotThrow(() => validate(flow));
  assert.throws(() => validate({ ...flow, path_receipts: undefined }), /every issued path/);
  assert.throws(() => validate({ ...flow, path_receipts: [flow.path_receipts[0]] }), /every issued path/);
  assert.throws(() => validate({
    ...flow, path_receipts: [flow.path_receipts[0], [1, "An ineligible order is declined.", [citation(0, 1)]]],
  }), /every edge/);
  assert.throws(() => validate({
    ...flow, path_receipts: [flow.path_receipts[0], [1, "An ineligible order is declined.", [citation(0, 1), citation(1, 3)]]],
  }), /anchor to a mapped endpoint/);
  assert.throws(() => validate({
    ...flow, path_receipts: [flow.path_receipts[0], flow.path_receipts[0]],
  }), /duplicate issued path/);
});

test("standalone modules retain compact node receipts and unmapped flows are reported without forced checks", () => {
  const module = { id: "module:history", status: "checked", evidence: [citation("history", 5)], outcome: "Keeps order history." };
  const unmapped = { id: "flow:resume", status: "unresolved", evidence: [], outcome: "No entry point established." };
  const partial = { ...flow, status: "unresolved", path_receipts: [flow.path_receipts[0]] };
  assert.doesNotThrow(() => validatePurposeTraces(tasks, [module, unmapped, partial], inspected));
  assert.throws(() => validatePurposeTraces(tasks, [{ ...unmapped, status: "checked" }], inspected), /Unmapped critical flow/);
  const coverage = purposeTraceCoverage(tasks, [{ reviewer: "lead", traces: [module, partial] }]);
  assert.deepEqual(coverage[0].checked_by, []);
  assert.deepEqual(coverage[2].checked_by, ["lead"]);
  assert.equal(coverage[1].mapping_limit, "No resume trigger found in admitted source.");
});

test("inspected but unanchored nodes and transitions do not qualify as evidence", () => {
  const unanchoredMap = { ...map, nodes: map.nodes.map(n =>
    ["check", "post", "history"].includes(n.id) ? { ...n, regions: [] } : n) };
  const obligations = purposeObligations(unanchoredMap, [
    { id: "checkout", name: "Checkout" }, { id: "resume", name: "Resume" },
  ]);
  assert.throws(() => validatePurposeTraces(obligations, [flow], inspected), /anchor to a mapped endpoint/);
  assert.throws(() => validatePurposeTraces(obligations, [{
    id: "module:history", status: "checked", evidence: [citation("history", 5)], outcome: "Keeps order history.",
  }], inspected), /evidence for every node/);
});
