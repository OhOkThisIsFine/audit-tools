import assert from "node:assert/strict";
import test from "node:test";
import { measurePurposeCoverage } from "../dist/audit/orchestrator/purposeCoverage.js";

const span = (path, start_line, end_line = start_line) => ({ path, start_line, end_line });
const claim = (owner, ...regions) => ({ owner, regions });

test("measures UTF-8 source union and keeps unnamed, unmapped code in scope", () => {
  const result = measurePurposeCoverage(
    { "z.ts": "wiring\n", "a.ts": "é\r\n😀\r\nlast", "empty.ts": "" },
    [claim("reviewer", span("a.ts", 1, 2), span("a.ts", 2, 3))],
  );
  assert.deepEqual(result, {
    total_lines: 4, covered_lines: 3,
    total_bytes: 19, covered_bytes: 12,
    uncovered: [span("z.ts", 1)], multiply_owned: [], owner_bytes: { reviewer: 12 },
  });
});

test("reports duplicate ownership by region without counting repeated claims twice", () => {
  const result = measurePurposeCoverage({ "app.ts": "a\nb\nc\nd\ne\n" }, [
    claim("z", span("app.ts", 1, 4)),
    claim("a", span("app.ts", 2, 4), span("app.ts", 3)),
    claim("z", span("app.ts", 2, 3)),
  ]);
  assert.deepEqual(result.multiply_owned, [{ ...span("app.ts", 2, 4), owners: ["a", "z"] }]);
  assert.deepEqual(result.owner_bytes, { a: 6, z: 8 });
  assert.deepEqual(result.uncovered, [span("app.ts", 5)]);
  assert.equal(result.covered_bytes, 8);
});

test("does not accept unknown or impossible source references", () => {
  const sources = { "a.ts": "x\n", "empty.ts": "" };
  assert.throws(() => measurePurposeCoverage(sources, [claim("x", span("toString", 1))]), /unknown source/);
  for (const region of [span("a.ts", 0), span("a.ts", 1, 2),
    span("a.ts", 1, 0), span("a.ts", 0.5, 1), span("empty.ts", 1)]) {
    assert.throws(() => measurePurposeCoverage(sources, [claim("x", region)]), /Invalid purpose coverage range/);
  }
  assert.throws(() => measurePurposeCoverage(sources, [claim("")]), /nonempty owner/);
});

test("counts blank lines without adding a phantom line after a final newline", () => {
  const result = measurePurposeCoverage({ "a.ts": "\n\n" }, [
    claim("constructor", span("a.ts", 2)), claim("__proto__", span("a.ts", 1)),
  ]);
  assert.deepEqual(result.uncovered, []);
  assert.equal(result.covered_lines, 2);
  assert.equal(result.covered_bytes, 2);
  assert.equal(Object.hasOwn(result.owner_bytes, "__proto__"), true);
  assert.equal(result.owner_bytes.__proto__, 1);
});
