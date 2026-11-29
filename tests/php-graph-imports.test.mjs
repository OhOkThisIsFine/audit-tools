import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildRepoManifest } from "../dist/audit/extractors/fileInventory.js";
import { buildGraphBundle, buildGraphBundleFromFs } from "../dist/audit/extractors/graph.js";

function imports(files, excluded = []) {
  const manifest = buildRepoManifest("php-demo", Object.entries(files).map(([path, source]) => ({
    path, size_bytes: Buffer.byteLength(source),
  })));
  for (const file of manifest.files) if (excluded.includes(file.path)) file.excluded = true;
  return buildGraphBundle(manifest, undefined, { fileContents: files }).graphs.imports
    .filter(edge => edge.kind === "php-class-import")
    .map(({ from, to }) => [from, to]);
}

test("resolves ordinary PHP imports to unique in-scope declarations, not similar file names", async t => {
  const files = {
    "src/Catalog.php": String.raw`<?php
namespace Demo;
use Demo\Domain\Thing as Product; // Real import.
use \Demo\Contracts\Price;
use function Demo\Domain\helper;
use const Demo\Domain\FLAG;
final class Catalog {
    use Product;
    public function callback($x) { return function () use ($x) {}; }
}
`,
    "src/domain.php": String.raw`<?php namespace Demo\Domain { final class Thing {} }`,
    "tests/ThingTest.php": String.raw`<?php namespace Demo\Tests; class Thing {}`,
    "src/contracts.php": String.raw`<?php namespace Demo\Contracts; interface Price {}`,
    "src/helpers.php": String.raw`<?php namespace Demo\Domain; class helper {} class FLAG {}`,
  };
  assert.deepEqual(imports(files), [["src/Catalog.php", "src/contracts.php"], ["src/Catalog.php", "src/domain.php"]]);
  assert.deepEqual(imports(files, ["src/domain.php"]), [["src/Catalog.php", "src/contracts.php"]]);
  const root = await mkdtemp(join(tmpdir(), "audit-php-graph-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = buildRepoManifest("php-demo", Object.entries(files).map(([path, source]) => ({
    path, size_bytes: Buffer.byteLength(source),
  })));
  for (const [path, source] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, source);
  }
  const graph = await buildGraphBundleFromFs(manifest, root);
  assert.deepEqual(graph.graphs.imports.filter(edge => edge.kind === "php-class-import").map(e => [e.from, e.to]), imports(files));
});

test("does not guess when a namespace declaration or alias is ambiguous", () => {
  assert.deepEqual(imports({
    "src/main.php": String.raw`<?php namespace Demo; use One\Item, Two\Item as Item; use Three\Dup;`,
    "src/one.php": String.raw`<?php namespace One; class Item {}`,
    "src/two.php": String.raw`<?php namespace Two; class Item {}`,
    "src/dup1.php": String.raw`<?php namespace Three; class Dup {}`,
    "src/dup2.php": String.raw`<?php namespace THREE; class DUP {}`,
  }), []);
});

test("ignores apparent imports in strings, comments, trait bodies, heredocs and unsupported groups", () => {
  assert.deepEqual(imports({
    "src/main.php": String.raw`<?php namespace Demo;
/* use Other\Item; */
echo "use Other\Item;";
use Other\{Item};
class Main { use Item; }
`,
    "src/heredoc.php": String.raw`<?php namespace Demo;
echo <<<CONTENT
use Other\Item;
CONTENT;
`,
    "src/item.php": String.raw`<?php namespace Other; class Item {}`,
  }), []);
});
