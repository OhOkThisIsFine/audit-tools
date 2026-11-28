import assert from "node:assert/strict";
import test from "node:test";
import { mapWithConcurrency } from "../dist/shared/concurrency.js";

test("numeric worker limits preserve ordered, once-only results", async () => {
  for (const [limit, expectedCap] of [[NaN, 1], [-Infinity, 1], [2.9, 2], [Infinity, 3]]) {
    const started = [];
    const finished = [];
    let release;
    const first = new Promise(resolve => { release = resolve; });
    const pending = mapWithConcurrency(["a", "b", "c"], limit, async (item, index) => {
      started.push(index);
      if (index === 0) await first;
      finished.push(index);
      return item.toUpperCase();
    });
    assert.equal(started.length, expectedCap, String(limit));
    release();
    assert.deepEqual(await pending, ["A", "B", "C"]);
    assert.deepEqual(started, [0, 1, 2]);
    if (expectedCap > 1) assert.notEqual(finished[0], 0);
  }
  assert.deepEqual(await mapWithConcurrency([], NaN, () => assert.fail("no call")), []);
  const error = new Error("callback failure");
  await assert.rejects(mapWithConcurrency([0], NaN, async () => { throw error; }), error);
});
