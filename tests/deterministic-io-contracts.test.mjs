import assert from "node:assert/strict";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { resolveWithinRoot as resolveWithinRootBuildFree } from "../scripts/shared/primitives.mjs";

test("shared source serialization, scalar paths, and lexical containment", async (t) => {
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  t.after(unregister);
  const { stableStringify } = await import("../src/shared/stableStringify.ts");
  const { readJsonStringScalar } = await import("../src/shared/io/json.ts");
  const { resolveWithinRoot } = await import("../src/shared/io/pathContainment.ts");

  await t.test("serializes every sparse array position without changing dense or object output", () => {
    const sparse = new Array(5);
    sparse[1] = "first";
    sparse[3] = new Array(1);
    const dense = [null, "first", undefined, [undefined], null];
    const serialized = stableStringify(sparse);
    assert.equal(serialized, stableStringify(dense));
    assert.deepEqual(JSON.parse(serialized), [null, "first", null, [null], null]);
    assert.equal(stableStringify(new Array(1)), "[null]");
    assert.equal(stableStringify({ z: undefined, b: [undefined, null], a: true }), '{"a":true,"b":[null,null]}');
    assert.equal(stableStringify(undefined), "null");
  });

  await t.test("applies canonical index syntax only to arrays", async (fixture) => {
    const dir = await mkdtemp(join(tmpdir(), "deterministic-io-"));
    const path = join(dir, "scalar.json");
    fixture.after(async () => {
      await unlink(path);
      await rmdir(dir);
    });
    const array = Array.from({ length: 11 }, (_, index) => String(index));
    const object = { "": "empty", "01": "padded", " 0 ": "spaces" };
    await writeFile(path, JSON.stringify({ array, object }));
    for (const segment of ["0", "1", "10"]) {
      assert.equal(await readJsonStringScalar(path, ["array", segment]), segment);
    }
    for (const [segment, value] of Object.entries(object)) {
      assert.equal(await readJsonStringScalar(path, ["object", segment]), value);
    }
    for (const segment of ["", " ", "\t", " 0 ", "0\n", "00", "01", "+1", "-0", "-1", "0x1", "1e0", "1.0", "11", "9007199254740993"]) {
      assert.equal(await readJsonStringScalar(path, ["array", segment]), undefined, JSON.stringify(segment));
    }
  });

  await t.test("matches lexical root spelling and containment in both implementations", () => {
    const root = resolve(tmpdir(), "deterministic-io-root");
    for (const resolvePath of [resolveWithinRoot, resolveWithinRootBuildFree]) {
      for (const candidate of [".", root]) {
        assert.equal(resolvePath(root, candidate), root);
        assert.equal(resolvePath(root, candidate, { allowRoot: false }), null);
      }
      assert.equal(resolvePath(root, ""), null);
      assert.equal(resolvePath(root, "", { allowRoot: false }), null);
      assert.equal(resolvePath(root, "..cache", { allowRoot: false }), join(root, "..cache"));
      assert.equal(resolvePath(root, "../outside"), null);
    }
  });
});
