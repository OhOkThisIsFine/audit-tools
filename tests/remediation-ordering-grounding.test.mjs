import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";

// The default contract runner uses plain Node. Use this checkout's TS aliases
// even there, so neither source module can pick up a previously built package.
const tsx = register({
  namespace: "remediation-ordering-grounding",
  tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
});
const { applyIntentOrdering } = await tsx.import("../src/remediate/intent/intentOrdering.ts", import.meta.url);
const { groundExtractedFindings } = await tsx.import("../src/remediate/phases/grounding.ts", import.meta.url);
await tsx.unregister();

test("intent orders confirmed occupants without moving other severity slots or changing membership", () => {
  const finding = (id, severity, path, verification_status) => Object.freeze({
    id, severity, verification_status, affected_files: Object.freeze([{ path }]),
  });
  const unit = (id, ...ids) => Object.freeze({ id, source_finding_ids: Object.freeze(ids) });
  const findings = Object.freeze([
    finding("ordinary", "low", "focus/shared.txt"),
    finding("confirmed", "low", "focus/shared.txt", "judge_confirmed"),
    finding("high", "high", "other.txt"),
    finding("medium", "medium", "other.txt"),
    finding("above", "critical", "focus/front.txt"),
  ]);
  const a = unit("a", "high", "ordinary");
  const b = unit("b", "medium", "ordinary");
  const c = unit("c", "high", "confirmed");
  const d = unit("d", "high", "ordinary");
  const e = unit("e", "confirmed", "high");
  const front = unit("front", "above");
  const units = Object.freeze([a, b, c, d, e, front]);
  const none = { lensWeights: {}, prioritySignals: [], scopeEmphasis: [], scopeExclusions: [] };
  const unchanged = applyIntentOrdering(findings, units, none);
  assert.equal(unchanged.units, units);
  assert.equal(unchanged.findings, findings);

  const ordered = applyIntentOrdering(findings, units, { ...none, scopeEmphasis: ["focus on focus/"] });
  assert.deepEqual(ordered.units, [front, c, b, e, a, d]);
  assert.equal(ordered.findings, findings);
  assert.deepEqual(units, [a, b, c, d, e, front]);
  assert.deepEqual(c.source_finding_ids, ["high", "confirmed"]);
  assert.ok(ordered.units.every((entry) => units.includes(entry)));
});

test("initial and repaired citations resolve tracked basenames and keep existing line data", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remediation-grounding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["first", "second"]) mkdirSync(join(root, dir));
  const trackedPaths = new Set(["first/nested.txt", "first/common.txt", "second/common.txt", "root.txt"]);
  for (const path of trackedPaths) {
    writeFileSync(join(root, path), "first line\nsecond line\nthird line\n");
  }

  const initialSpan = { path: "nested.txt", line_start: 1, line_end: 2 };
  const rootSpan = { path: "root.txt", line_start: 2, line_end: 2 };
  const initial = {
    id: "initial",
    affected_files: [initialSpan, { ...initialSpan, path: "first/nested.txt" }, rootSpan, { path: "nested.txt", line_start: 3 }],
    evidence: ["first/nested.txt:2"],
  };
  const repair = { id: "repair", affected_files: [{ path: "absent.txt" }], evidence: ["first/nested.txt:1"] };
  const repairAlias = { id: "repair-alias", affected_files: [{ path: "absent.txt" }], evidence: ["first/nested.txt:1"] };
  const ambiguous = { id: "ambiguous", affected_files: [{ path: "ambiguous.txt" }], evidence: ["first/nested.txt:1"] };
  const missing = { id: "missing", affected_files: [{ path: "missing.txt" }], evidence: ["first/nested.txt:1"] };
  const boundCitations = [{ ...initialSpan }, { ...initialSpan, path: "first/nested.txt" }];
  const bound = {
    id: "bound",
    affected_files: boundCitations,
    question_review_sources: [{ finding_id: "bound-source" }],
    evidence: ["first/nested.txt:1"],
    evidence_grounded: true,
  };
  const boundSnapshot = structuredClone(bound);
  let repairs = 0;
  const result = await groundExtractedFindings([initial, repair, repairAlias, ambiguous, missing, bound], {
    root,
    trackedPaths,
    async repairZeroPathFindings(requests) {
      repairs++;
      assert.deepEqual(requests.map(({ finding }) => finding.id), ["repair", "repair-alias", "ambiguous", "missing"]);
      return new Map([
        ["repair", ["nested.txt"]],
        ["repair-alias", ["./first/nested.txt", "nested.txt", "first\\nested.txt", "root.txt"]],
        ["ambiguous", ["common.txt"]],
        ["missing", ["not-tracked.txt"]],
      ]);
    },
  });
  assert.equal(repairs, 1);
  assert.deepEqual(result.findings, [initial, repair, repairAlias, bound]);
  assert.deepEqual(initial.affected_files, [{ ...initialSpan, path: "first/nested.txt" }, rootSpan, { path: "first/nested.txt", line_start: 3 }]);
  assert.equal(initial.affected_files[1], rootSpan);
  assert.deepEqual(repair.affected_files, [{ path: "first/nested.txt" }]);
  assert.deepEqual(repairAlias.affected_files, [{ path: "first/nested.txt" }, { path: "root.txt" }]);
  assert.deepEqual(result.dropped.map(({ finding, phantomPaths }) => [finding.id, phantomPaths]), [
    ["ambiguous", ["ambiguous.txt"]],
    ["missing", ["missing.txt"]],
  ]);
  assert.deepEqual(result.ungroundedFindingIds, []);
  assert.equal(bound.affected_files, boundCitations);
  assert.deepEqual(bound, boundSnapshot);
});
