import assert from "node:assert/strict";
import test from "node:test";
import { collectYamlStringScalars } from "../dist/audit/extractors/graphManifestEdges/yaml.js";
import { extractYamlPathReferenceEdges } from "../dist/audit/extractors/graphManifestEdges/yamlPaths.js";

const source = "deploy/main.yaml";
const targets = ["config/shared.yaml", "deploy/local/one.toml", "config/last.json"];
const lookup = new Map([...targets, source, "config/key.yaml"].map(path => [path, path]));

test("YAML path references preserve encounter order, resolution and unique local targets", () => {
  const manifest = [
    "jobs:",
    "  - inputs:",
    "      config/key.yaml: config/shared.yaml",
    "      additional: [local/one.toml, ./config/shared.yaml, config/last.json]",
    "ignored: [deploy/main.yaml, 'https://example.test/config/shared.yaml', absent/file.yaml]",
  ].join("\n");
  const edges = extractYamlPathReferenceEdges(source, manifest, lookup);
  assert.deepEqual(edges.map(edge => edge.to), targets);
  assert.ok(edges.every(edge => edge.from === source && edge.kind === "yaml-path-reference-link"));
  assert.equal(edges[0].reason, "YAML file references path 'config/shared.yaml'.");
});

test("malformed YAML continues to yield no path references", () => {
  assert.deepEqual(extractYamlPathReferenceEdges(source, "value: [config/shared.yaml", lookup), []);
});

test("shared acyclic containers contribute once per walk, not once per parent", () => {
  const sequence = ["one", "two"];
  const mapping = { sequence, tail: "three" };
  const root = [mapping, "between", { sequence, mapping }, ["one"]];
  const output = ["before"];
  assert.equal(collectYamlStringScalars(root, output), output);
  assert.deepEqual(output, ["before", "one", "two", "three", "between", "one"]);
  assert.deepEqual(collectYamlStringScalars(mapping), ["one", "two", "three"]);
});

test("an internal nested collection is walked independent of call-stack depth", () => {
  let root = "leaf";
  for (let i = 0; i < 20_000; i++) root = i % 2 === 0 ? [root] : { child: root };
  assert.deepEqual(collectYamlStringScalars([root, "after"]), ["leaf", "after"]);
});
