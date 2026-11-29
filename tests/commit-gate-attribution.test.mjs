import assert from "node:assert/strict";
import test from "node:test";
import { parseAttributionLine } from "../scripts/shared/vitestGateVerdict.mjs";

test("the commit gate can relay an attribution, but ordinary output never supplies a cause", () => {
  const prefix = "[vitest-gate] ATTRIBUTION:";
  assert.equal(parseAttributionLine("A deterministic check failed."), null);
  assert.deepEqual(parseAttributionLine(prefix + " unattributable — no result"), {
    attributable: false, reason: "no result",
  });
  assert.deepEqual(parseAttributionLine(prefix + " files=old.test.mjs\r\n" +
    prefix + " files= a.test.mjs, b.test.mjs\ntail"), {
    attributable: true, failedFiles: ["a.test.mjs", "b.test.mjs"],
  });
});
