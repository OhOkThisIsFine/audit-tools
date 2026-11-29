import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXTERNAL_ANALYZER_CANDIDATES } from "../dist/shared/analyzers/candidates.js";
import { runExternalAnalyzer } from "../dist/shared/analyzers/acquisitionEngine.js";

const hadolintCandidate = EXTERNAL_ANALYZER_CANDIDATES.find(candidate => candidate.id === "hadolint");
const parseHadolint = stdout => hadolintCandidate.parse(stdout);

const diagnostic = file => ({
  file, line: 1, column: 1, code: "DL3007", level: "warning", message: "Use a pinned image tag",
});

test("Hadolint diagnostics cannot turn empty, malformed, or syntactically incomplete output into clean coverage", () => {
  assert.equal(parseHadolint("").parse_failed, true);
  assert.equal(parseHadolint("{}").parse_failed, true);
  assert.deepEqual(parseHadolint("[]"), { items: [] });
  const row = diagnostic("Dockerfile");
  const parsed = parseHadolint(JSON.stringify([row, { file: "Dockerfile" }]));
  assert.equal(parsed.items[0].rule, "DL3007");
  assert.equal(parsed.dropped_rows, 1);
  const incomplete = parseHadolint(JSON.stringify([{ ...row, code: "DL1000", level: "error" }]));
  assert.equal(incomplete.items[0].rule, "DL1000");
  assert.equal(incomplete.measurement_failed, true);
});

test("Hadolint compares clean and finding runs only with equivalent explicit root inputs", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-hadolint-receipt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ambientOptions = Object.entries(process.env).filter(([key]) => /^HADOLINT_/iu.test(key));
  for (const [key] of ambientOptions) delete process.env[key];
  t.after(() => { for (const [key, value] of ambientOptions) process.env[key] = value; });
  const binary = join(root, "hadolint");
  const file = join(root, "Dockerfile");
  const config = join(root, ".hadolint.yaml");
  await writeFile(binary, "synthetic pinned binary");
  await writeFile(file, "FROM alpine:latest\n");
  let rows = [diagnostic(file)];
  let stderr = "";
  let overrideExit;
  const run = async (args, cwd) => {
    assert.equal(cwd, root);
    assert.equal(args.at(-1), file);
    return { status: overrideExit ?? (rows.length ? 1 : 0), stdout: JSON.stringify(rows), stderr, duration_ms: 0 };
  };
  const scan = () => runExternalAnalyzer(hadolintCandidate, root, { resolvedBinaries: { hadolint: binary }, run });
  assert.equal((await scan()).status.comparison_fingerprint, undefined);
  await writeFile(config, "ignored: []\n");
  const original = await scan();
  const receipt = original.status.comparison_fingerprint;
  assert.ok(receipt);
  assert.equal(original.status.findings_exit_is_complete, true);
  assert.equal(original.results.results[0].provenance.comparison_fingerprint, receipt);
  await writeFile(file, "FROM alpine:3.21.3\n");
  rows = [];
  const clean = await scan();
  assert.equal(clean.status.status, "success");
  assert.equal(clean.status.comparison_fingerprint, receipt);
  stderr = "unexpected analyzer output";
  assert.equal((await scan()).status.comparison_fingerprint, undefined);
  stderr = "";
  overrideExit = 1;
  assert.equal((await scan()).status.comparison_fingerprint, undefined);
  overrideExit = undefined;
  await writeFile(file, "# hadolint ignore=DL3007\nFROM alpine:latest\n");
  assert.equal((await scan()).status.comparison_fingerprint, undefined);
  await writeFile(file, "FROM alpine:3.21.3\n");
  try {
    process.env.HADOLINT_IGNORE = "DL3007";
    assert.equal((await scan()).status.comparison_fingerprint, undefined);
  } finally {
    delete process.env.HADOLINT_IGNORE;
  }
  await writeFile(config, "ignored: [DL3007]\n");
  assert.notEqual((await scan()).status.comparison_fingerprint, receipt);
  rows = [{ ...diagnostic(file), code: "DL1000", level: "error" }];
  assert.equal((await scan()).status.comparison_fingerprint, undefined);
});
