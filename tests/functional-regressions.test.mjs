import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const checkout = resolve(process.env.AUDIT_TOOLS_TRIAL_CHECKOUT ?? process.cwd());
const load = file => import(pathToFileURL(join(checkout, "dist", file)).href);

test("audit route evidence comes from executable code, not comments or a closing-tag prefix", async () => {
  const { extractConventionalRouteEvidence } = await load("audit/extractors/graphRoutes.js");
  const { routeScriptSource } = await load("audit/extractors/graphRouteSources.js");
  const source = '/*\nexport function DELETE() {}\n*/\nexport function GET() {}';
  const routes = extractConventionalRouteEvidence("app/api/orders/route.ts", source);
  assert.deepEqual(routes.map(route => route.method), ["GET"]);
  const script = routeScriptSource("Orders.vue", '<script>\nconst example = "</script-not-a-close>";\nconst marker = 42;\n</script><aside>outside</aside>');
  assert.match(script,/const marker = 42/);
  assert.doesNotMatch(script,/outside/);
});

test("registered HTML and Python analyzers emit local edges; SQL recognizes files without emitting edges", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-language-"));
  const fixtures = {
    "index.HTML": '<script src="./a.js?v=1"></script><link href="./theme.css#light"><img src="./a.js"><img src="https://example.invalid/b.png">',
    "main.py": "import alpha as a, beta\nfrom gamma import thing as t\n",
    "schema.SQL": "CREATE TABLE sample (id INTEGER);",
    "a.js": "",
    "theme.css": "",
    "alpha.py": "",
    "beta.py": "",
    "gamma.py": "",
  };
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("audit-language-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  for (const [file, source] of Object.entries(fixtures)) {
    await writeFile(join(root, file), source);
  }
  const { ANALYZER_REGISTRY } = await load("audit/extractors/analyzers/registry.js");
  const { graphLookupKey } = await load("audit/extractors/graphPathUtils.js");
  const includedFiles = Object.keys(fixtures);
  const context = {
    root,
    includedFiles,
    pathLookup: new Map(includedFiles.map(file => [graphLookupKey(file), file])),
  };
  const cases = [
    ["html", "index.HTML", [["a.js", "html-resource"], ["theme.css", "html-resource"]]],
    ["python", "main.py", [["alpha.py", "py-import"], ["beta.py", "py-import"], ["gamma.py", "py-from-import"]]],
    ["sql", "schema.SQL", []],
  ];
  for (const [id, source, expected] of cases) {
    const analyzer = ANALYZER_REGISTRY.find(entry => entry.id === id);
    assert.ok(analyzer, `${id} must be registered`);
    const supported = includedFiles.filter(file => analyzer.supports(file));
    assert.ok(supported.includes(source));
    const { edges } = await analyzer.analyze(supported, context);
    assert.deepEqual(edges.map(({ from, to, kind }) => [from, to, kind]).sort(),
      expected.map(([to, kind]) => [source, to, kind]));
  }
});

test("verification can suggest a declared Make test without running or taking authority from it", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "verify-discovery-"));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("verify-discovery-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  const { suggestDeclaredMakeTest, discoverProjectCommands } = await load("shared/tooling/testCommand.js");
  await writeFile(join(root,"Makefile"), "test:\n\t@echo fixture\n");
  assert.deepEqual(suggestDeclaredMakeTest(root), ["make","test"]);
  assert.notDeepEqual(discoverProjectCommands(root).test, ["make","test"]);
  await writeFile(join(root,"GNUmakefile"), "build:\n\t@echo fixture\n");
  assert.equal(suggestDeclaredMakeTest(root),undefined);
});

test("charter validation counts account lanes and assembly still requires one silent presence lane", async () => {
  const { CharterComparisonSubmissionSchema, assembleComparison } = await load("shared/decompose/charterExtraction.js");
  const { CharterDifferenceSchema, CharterDifferenceQuestionSchema } = await load("shared/types/charter.js");
  const stated = { kind: "stated", claim: "Stated purpose", provenance: [] };
  const structural = { kind: "structural", claim: "Structural purpose", provenance: [] };
  const members = [stated, structural].map(({ kind }) => ({ kind, node_ids: [kind] }));
  const correspondence = { verdict: "confirm", candidate_id: "candidate", members };
  const withDifference = difference => ({ correspondences: [correspondence], differences: [difference] });
  const params = {
    candidates: [{ candidate_id: "candidate", members, evidence: [] }],
    graphs: members.map(({ kind }) => ({ kind, nodes: [{ node_id: kind }], edges: [] })),
    universe: new Set(),
  };

  for (const [dimension, accounts, valid] of [
    ["purpose", [stated, structural], true],
    ["purpose", [stated, { ...stated, claim: "Another stated purpose" }], false],
    ["presence", [stated], true],
  ]) {
    const core = { dimension, accounts, relation: "complementary" };
    const input = { ...core, correspondence: 0, gap: "Compare the reported purpose" };
    const host = CharterComparisonSubmissionSchema.safeParse(withDifference(input));
    assert.equal(host.success, valid, "host difference");
    const persisted = CharterDifferenceSchema.safeParse({
      ...core, difference_id: "difference", correspondence_id: "correspondence",
      gap: input.gap, routed_to: "none", finding_candidate: false,
    });
    assert.equal(persisted.success, valid, "persisted difference");
    const question = CharterDifferenceQuestionSchema.safeParse({
      ...core, difference_id: "difference", request_id: "request",
      question: "Which account governs?", value: { blast_radius: 0, cascade_count: 0 },
      disposition: "interactive",
    });
    assert.equal(question.success, valid, "persisted question");
    if (valid) {
      const result = assembleComparison(host.data, params);
      assert.deepEqual(result.validation_issues, []);
      assert.equal(result.differences.length, 1);
      assert.ok(CharterDifferenceSchema.safeParse(result.differences[0]).success);
    } else {
      for (const result of [host, persisted, question]) {
        assert.equal(result.error.issues.length, 1);
        assert.equal(result.error.issues[0].path.at(-1), "accounts");
      }
    }
  }

  const noSilentLane = CharterComparisonSubmissionSchema.parse(withDifference({
    dimension: "presence", relation: "complementary", correspondence: 0,
    accounts: [stated, structural], gap: "No channel is absent",
  }));
  const invalid = assembleComparison(noSilentLane, params);
  assert.deepEqual(invalid.differences, []);
  assert.equal(invalid.validation_issues.length, 1);
  assert.match(invalid.validation_issues[0], /must leave EXACTLY ONE channel/);
});
