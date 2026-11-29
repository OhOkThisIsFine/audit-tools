import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

let sourceModules;

function source() {
  // Register inside the test so the default Node inventory needs no preload or
  // dist. Do not namespace imports: the runtime initializes its WASM via fs.
  sourceModules ??= (async () => {
    const { register } = await import("tsx/esm/api");
    register({ tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)) });
    const [registry, executor, batch, capability] = await Promise.all([
      import("../src/audit/extractors/analyzers/registry.ts"),
      import("../src/audit/orchestrator/graphEnrichmentExecutor.ts"),
      import("../src/audit/extractors/analyzers/treeSitterBatch.ts"),
      import("../src/audit/types/analyzerCapability.ts"),
    ]);
    return { ...registry, ...executor, ...batch, ...capability };
  })();
  return sourceModules;
}

const files = {
  "parcel.py": "import packing\n",
  "packing.py": "label = 'hello'\n",
  "page.html": '<link rel="stylesheet" href="theme.css">\n',
  "theme.css": '@import "base.css";\n',
  "base.css": "body { color: navy; }\n",
};
const floor = { graphs: { references: [{ from: "parcel.py", to: "page.html", kind: "fixture-floor" }] } };

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "graph-parser-capability-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "repo");
  const cacheRoot = join(parent, "cache");
  await Promise.all([mkdir(root), mkdir(cacheRoot)]);
  await Promise.all(Object.entries(files).map(([path, content]) => writeFile(join(root, path), content)));
  return {
    root,
    cacheRoot,
    bundle: {
      repo_manifest: { files: Object.keys(files).map(path => ({ path })) },
      graph_bundle: floor,
    },
  };
}

test("source parser contributes Python, HTML and CSS from runtime dependencies", async t => {
  const { resolveAnalyzerPlan, runGraphEnrichmentExecutor, AnalyzerCapabilityRecordSchema } = await source();
  const { root, cacheRoot, bundle } = await fixture(t);
  const plan = resolveAnalyzerPlan(root, undefined, Object.keys(files), { cacheRoot });
  const analyzers = ["python", "html", "css"];
  for (const id of analyzers) {
    const row = plan.find(entry => entry.id === id);
    assert.equal(row.resolution, "bundled");
    assert.equal(row.path, undefined);
  }

  const { updated } = await runGraphEnrichmentExecutor(bundle, { root, cacheRoot });
  const marker = AnalyzerCapabilityRecordSchema.parse(updated.analyzer_capability);
  assert.equal(marker.coverage, "findings");
  for (const id of analyzers) {
    const row = marker.analyzers.find(entry => entry.id === id);
    assert.equal(row.resolution, "bundled", id);
    assert.ok(row.edges_added > 0, id);
  }
  const graph = updated.graph_bundle;
  assert.deepEqual(graph.analyzers_used, ["css", "html", "python"]);
  const edges = [...graph.graphs.imports, ...graph.graphs.references];
  for (const [from, to, kind] of [
    ["parcel.py", "packing.py", "py-import"],
    ["page.html", "theme.css", "html-resource"],
    ["theme.css", "base.css", "css-import"],
  ]) {
    assert.ok(edges.some(edge => edge.from === from && edge.to === to && edge.kind === kind), kind);
  }
  assert.ok(edges.some(edge => edge.kind === "fixture-floor"));
});

test("working zero-edge pass and unavailable bundled parser retain the floor with different coverage", async t => {
  const { runGraphEnrichmentExecutor, analyzeTreeSitterFiles, analyzerEntryOutcome, degradedAnalyzerEntries } = await source();
  const { root, cacheRoot, bundle } = await fixture(t);
  for (const works of [true, false]) {
    let loaded = 0;
    let parsed = 0;
    let cleaned = 0;
    const registry = [{
      id: "fixture-parser",
      dependency: "web-tree-sitter",
      bundledAvailable: () => true,
      supports: file => file === "parcel.py",
      analyze: (files, context) => analyzeTreeSitterFiles(files, context, "python", "fixture", () => {},
        async (grammar, dependencyPath) => {
          assert.equal(grammar, "python");
          assert.equal(dependencyPath, undefined);
          loaded += 1;
          if (!works) return undefined;
          return {
            parse() {
              parsed += 1;
              return { rootNode: {}, delete() { cleaned += 1; } };
            },
            delete() { cleaned += 1; },
          };
        }),
    }];
    const { updated, artifacts_written } = await runGraphEnrichmentExecutor(bundle, { root, cacheRoot, registry });
    assert.equal(loaded, 1);
    assert.equal(parsed, Number(works));
    assert.equal(cleaned, works ? 2 : 0);
    assert.strictEqual(updated.graph_bundle, floor);
    assert.deepEqual(artifacts_written, ["analyzer_capability.json"]);
    const record = updated.analyzer_capability;
    const [row] = record.analyzers;
    assert.equal(row.resolution, "bundled");
    assert.equal(row.edges_added, 0);
    assert.equal(row.routes_added, 0);
    const outcome = works ? "clean" : "degraded";
    assert.equal(record.coverage, outcome);
    assert.equal(analyzerEntryOutcome(row), outcome);
    if (works) {
      assert.equal(row.note, undefined);
      assert.deepEqual(degradedAnalyzerEntries(record), []);
    } else {
      assert.match(row.note, /parser for 'python' could not be loaded/);
      assert.deepEqual(degradedAnalyzerEntries(record), [row]);
    }
  }
});

test("skip, applicability, repo/cache precedence and install eligibility stay distinct", async t => {
  const { ANALYZER_REGISTRY, resolveAnalyzerPlan, needsInstallDecision, runGraphEnrichmentExecutor } = await source();
  const { root, cacheRoot, bundle } = await fixture(t);
  const settings = { python: "skip" };
  const plan = resolveAnalyzerPlan(root, settings, ["parcel.py", "main.ts", "query.sql"], { cacheRoot });
  const row = id => plan.find(entry => entry.id === id);
  assert.equal(row("python").resolution, "skip");
  assert.equal(row("html").resolution, "not_applicable");
  assert.equal(row("typescript").resolution, "absent");
  assert.ok(needsInstallDecision(row("typescript")));
  assert.equal(row("sql").resolution, "repo");
  assert.equal(row("sql").dependency, undefined);

  const skipped = ["python", "typescript"].map(id => ({
    id,
    supports: path => id === "python" && path.endsWith(".py"),
    dependency: "web-tree-sitter",
    bundledAvailable: () => assert.fail("unexpected dependency lookup"),
    analyze: () => assert.fail("unexpected analysis"),
  }));
  const omitted = await runGraphEnrichmentExecutor(bundle, { root, cacheRoot, registry: skipped, analyzers: settings });
  assert.deepEqual(omitted.updated.analyzer_capability.analyzers.map(entry => entry.resolution), ["skip", "not_applicable"]);

  // No package code: a missing entry tests genuine loader failure rather than
  // falling through to the bundled runtime after selecting repo/cache.
  const cachePackage = join(cacheRoot, "web-tree-sitter@fixture", "node_modules", "web-tree-sitter");
  const repoPackage = join(root, "node_modules", "web-tree-sitter");
  const python = ANALYZER_REGISTRY.find(analyzer => analyzer.id === "python");
  for (const [path, via] of [[cachePackage, "cache"], [repoPackage, "repo"]]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), '{"main":"missing.js"}');
    const planned = resolveAnalyzerPlan(root, undefined, ["parcel.py"], { cacheRoot }).find(entry => entry.id === "python");
    assert.equal(planned.resolution, via);
    assert.equal(planned.path, path);
    const { updated } = await runGraphEnrichmentExecutor(bundle, { root, cacheRoot, registry: [python] });
    const marker = updated.analyzer_capability;
    assert.equal(marker.analyzers[0].resolution, via);
    assert.equal(marker.analyzers[0].edges_added, 0);
    assert.equal(marker.coverage, "degraded");
    assert.strictEqual(updated.graph_bundle, floor);
  }
});

test("a real bundled grammar-load failure cannot claim coverage", async t => {
  const { ANALYZER_REGISTRY, runGraphEnrichmentExecutor, analyzeTreeSitterFiles, degradedAnalyzerEntries } = await source();
  const { root, cacheRoot, bundle } = await fixture(t);
  const python = ANALYZER_REGISTRY.find(analyzer => analyzer.id === "python");
  const registry = [{
    ...python,
    analyze: (files, context) => analyzeTreeSitterFiles(files, context, "fixture-missing-grammar", "fixture", () => {
      assert.fail("unavailable grammar must not collect edges");
    }),
  }];
  const { updated } = await runGraphEnrichmentExecutor(bundle, { root, cacheRoot, registry });
  const record = updated.analyzer_capability;
  assert.equal(record.coverage, "degraded");
  const [entry] = degradedAnalyzerEntries(record);
  assert.equal(entry.resolution, "bundled");
  assert.equal(entry.edges_added, 0);
  assert.match(entry.note, /fixture-missing-grammar/);
  assert.strictEqual(updated.graph_bundle, floor);
});
