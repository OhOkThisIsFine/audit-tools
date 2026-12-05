import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const sha256 = value => createHash("sha256").update(value).digest("hex");

async function withSourceFixture(t, run) {
  // The contract runner doesn't preload tsx. Its local registration also
  // resolves audit-tools/shared via this worktree's tsconfig, not dist.
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  try {
    const [inventory, graph, review, formats] = await Promise.all([
      import("../src/audit/extractors/fileInventory.ts"),
      import("../src/audit/extractors/graph.ts"),
      import("../src/audit/cli/reviewGraphCommand.ts"),
      import("../src/shared/types/graph.ts"),
    ]);
    const root = await mkdtemp(join(tmpdir(), "audit-graph-source-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const put = async (path, content) => {
      const to = join(root, path);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, content);
    };
    await run({ ...inventory, ...graph, ...review, ...formats, root, put });
  } finally {
    unregister();
  }
}

test("persisted file navigation reports the known baseline outcome, not link or index coverage", t =>
  withSourceFixture(t, async ({
    buildRepoManifest, buildGraphBundleFromFs, buildGraphBundle, mergeAnalyzerGraphContribution,
    GraphBundleSchema, buildReviewerGraph, readReviewGraphSourceDigest, queryReviewerGraph, root, put,
  }) => {
    const files = {
      "blank.js": "",
      "excluded.js": "// excluded",
      "missing.js": "// not present",
      "large.js": " ".repeat(512 * 1024 + 1),
      "unrecognized.fixtureextension": "not a supported source format",
      "zero.js": "const count = 0;",
    };
    const manifest = buildRepoManifest("source-pass-fixture", Object.entries(files).map(([path, text]) => ({
      path, size_bytes: Buffer.byteLength(text), hash: sha256(text),
    })));
    manifest.files.find(file => file.path === "excluded.js").excluded = true;
    for (const [path, text] of Object.entries(files)) if (path !== "missing.js") await put(path, text);

    const edgeCacheSink = {};
    await buildGraphBundleFromFs(manifest, root, undefined, { edgeCacheSink });
    const floor = await buildGraphBundleFromFs(manifest, root, undefined, { priorEdgeCache: edgeCacheSink.cache });
    const bundle = mergeAnalyzerGraphContribution(floor, [
      { from: "missing.js", to: "blank.js", kind: "dummy-one" },
      { from: "missing.js", to: "zero.js", kind: "dummy-two" },
      { from: "missing.js", to: "outside.js", kind: "outside" },
    ]);
    const persistedBundle = GraphBundleSchema.parse(JSON.parse(JSON.stringify(bundle)));
    const admitted = [...Object.keys(files), "omitted.js"];
    const source = sha256("dummy source fingerprint");
    const index = join(root, "review-graph.json");
    async function persist(graphText) {
      await put("review-graph.json", graphText);
      return sha256(graphText);
    }

    const text = buildReviewerGraph(persistedBundle, admitted, undefined, source);
    assert.equal(buildReviewerGraph(persistedBundle, [...admitted].reverse(), undefined, source), text);
    assert.equal(readReviewGraphSourceDigest(text), source);
    const digest = await persist(text);
    for (const [path, status] of Object.entries({
      "blank.js": "completed",
      "excluded.js": "excluded",
      "missing.js": "unreadable",
      "large.js": "oversize",
      "unrecognized.fixtureextension": "unsupported",
      "zero.js": "completed",
      "omitted.js": "omitted",
    })) {
      assert.equal((await queryReviewerGraph(index, digest, { path })).baseline_source_status, status);
    }
    assert.deepEqual(await queryReviewerGraph(index, digest, { path: "zero.js", direction: "outbound" }), {
      path: "zero.js", total: 0, edges: [], baseline_source_status: "completed",
    });
    assert.deepEqual(await queryReviewerGraph(index, digest, { path: "missing.js", limit: 1 }), {
      path: "missing.js", total: 2, edges: [
        { relation: "references", from: "missing.js", to: "blank.js", kind: "dummy-one" },
      ], baseline_source_status: "unreadable", next_offset: 1,
    });
    const nextPage = await queryReviewerGraph(index, digest, { path: "missing.js", offset: 1, limit: 1 });
    assert.equal(nextPage.edges[0].to, "zero.js");
    assert.equal(nextPage.next_offset, undefined);
    await assert.rejects(queryReviewerGraph(index, digest, { path: "outside.js" }), /not in the admitted/);
    await assert.rejects(queryReviewerGraph(index, source, { path: "zero.js" }), /no longer matches/);
    const symbols = await queryReviewerGraph(index, digest, { path: "zero.js", detail: "symbols" });
    assert.equal(symbols.status, "unavailable");
    assert.ok(!("baseline_source_status" in symbols));

    for (const legacy of [
      '{"version":1,"paths":["zero.js"],"edges":[]}',
      buildReviewerGraph(buildGraphBundle(manifest, undefined, { fileContents: files }), admitted),
    ]) {
      const legacyDigest = await persist(legacy);
      assert.equal((await queryReviewerGraph(index, legacyDigest, { path: "zero.js" })).baseline_source_status, "unknown");
    }
  }));

test("Maven module references decode XML text exactly once without expanding the admitted scope", t =>
  withSourceFixture(t, async ({ buildRepoManifest, buildGraphBundleFromFs, root, put }) => {
    const modules = [
      "deci&#109;al", "h&#x65;x", "named&amp;part", "literal&amp;#65;",
      "missing&amp;#66;", "unknown&madeup;", "invalid&#xZZ;", "bad&#1114112;",
      "surrogate&#xD800;", "incomplete&amp", "excluded&#x2d;module", "not-in-manifest",
    ];
    const entries = {
      "pom.xml": "<project><modules>" + modules.map(name => "<module>" + name + "</module>").join("") + "</modules></project>",
    };
    for (const folder of [
      "decimal", "hex", "named&part", "literal&#65;", "literalA", "missingB",
      "unknown&madeup;", "invalid&#xZZ;", "bad&#1114112;", "surrogate&#xD800;",
      "incomplete&amp", "excluded-module",
    ]) entries[folder + "/pom.xml"] = "<project/>";
    for (const [path, source] of Object.entries(entries)) await put(path, source);
    await put("not-in-manifest/pom.xml", "<project/>");
    const manifest = buildRepoManifest("maven-text-fixture", Object.entries(entries).map(([path, source]) => ({
      path, size_bytes: Buffer.byteLength(source),
    })));
    manifest.files.find(file => file.path === "excluded-module/pom.xml").excluded = true;
    const result = await buildGraphBundleFromFs(manifest, root);
    const links = Object.values(result.graphs).flat().filter(edge => edge.kind === "maven-module-link");
    assert.deepEqual(links.map(({ to }) => to).sort(), [
      "decimal/pom.xml", "hex/pom.xml", "literal&#65;/pom.xml", "named&part/pom.xml",
    ]);
  }));

test("graph resolves relative imports exactly when the frozen manifest has case-distinct paths", t =>
  withSourceFixture(t, async ({ buildRepoManifest, buildGraphBundle }) => {
    const files = {
      "src/start.ts": "import './Foo.js'; import './foo'; import './FOO';",
      "src/Foo.ts": "export const upper = 1;",
      "src/foo.ts": "export const lower = 2;",
    };
    for (const entries of [Object.entries(files), Object.entries(files).reverse()]) {
      const manifest = buildRepoManifest("case-distinct-paths", entries.map(([path, text]) => ({
        path, size_bytes: Buffer.byteLength(text), hash: sha256(text),
      })));
      const graph = buildGraphBundle(manifest, undefined, { fileContents: files });
      assert.deepEqual(graph.graphs.imports.filter(edge => edge.from === "src/start.ts")
        .map(edge => edge.to).sort(), ["src/Foo.ts", "src/foo.ts"]);
    }
    const wrongCase = { ...files, "src/start.ts": "import './FOO';" };
    const manifest = buildRepoManifest("case-distinct-paths", Object.entries(wrongCase).map(([path, text]) => ({
      path, size_bytes: Buffer.byteLength(text), hash: sha256(text),
    })));
    assert.deepEqual(buildGraphBundle(manifest, undefined, { fileContents: wrongCase }).graphs.imports, []);
  }));

test("manifest links and schema contracts preserve the spelled target path", t =>
  withSourceFixture(t, async () => {
    const { extractGoWorkspaceModuleEdges } = await import("../src/audit/extractors/graphManifestEdges/go.ts");
    const { extractPyprojectTestpathLinks } = await import("../src/audit/extractors/graphManifestEdges/pyproject.ts");
    const { extractTypescriptProjectReferenceEdges } = await import("../src/audit/extractors/graphManifestEdges/typescript.ts");
    const { extractSchemaContractTestEdges } = await import("../src/audit/extractors/graphSuites.ts");
    const lookup = new Map([
      "Module/go.mod", "module/go.mod", "ContractTests/conftest.py", "contracttests/conftest.py",
      "Packages/tsconfig.json", "packages/tsconfig.json", "schema/Order.schema.json", "schema/order.schema.json",
    ].map(path => [path,path]));
    assert.deepEqual(extractGoWorkspaceModuleEdges("go.work", "use ./Module\n", lookup).map(e => e.to), ["Module/go.mod"]);
    assert.deepEqual(extractPyprojectTestpathLinks("pyproject.toml",
      '[tool.pytest.ini_options]\ntestpaths = ["ContractTests"]\n', lookup).map(e => e.to), ["ContractTests/conftest.py"]);
    assert.deepEqual(extractTypescriptProjectReferenceEdges("tsconfig.json",
      '{"references":[{"path":"./Packages"}]}', lookup).map(e => e.to), ["Packages/tsconfig.json"]);
    assert.deepEqual(extractSchemaContractTestEdges("tests/schema.test.ts",
      'const name = "Order.schema.json";', lookup).map(e => e.to), ["schema/Order.schema.json"]);
  }));
