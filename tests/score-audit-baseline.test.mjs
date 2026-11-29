import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const entry = join(repo, "audit-code.mjs");

test("score-audit validates the baseline metric before writing outputs", t => {
  const temp = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(temp, "audit-score-baseline-"));
  t.after(() => {
    const path = realpathSync(fixture);
    assert.equal(path, fixture);
    assert.equal(dirname(path), temp);
    rmSync(path, { recursive: true, force: true });
  });
  const findings = join(fixture, "audit-findings.json");
  const labels = join(fixture, "labels.json");
  const baseline = join(fixture, "baseline.json");
  writeFileSync(findings, JSON.stringify({ findings: [] }));
  writeFileSync(labels, JSON.stringify({
    schema_version: "score-audit-corpus-labels/v1", run_id: "test", labels: [],
  }));
  const run = (name, baselineDocument) => {
    const out = join(fixture, name + ".json");
    const summary = join(fixture, name + ".md");
    if (baselineDocument !== undefined) writeFileSync(baseline, JSON.stringify(baselineDocument));
    const args = ["score-audit", "--findings", findings, "--labels", labels, "--out", out];
    if (baselineDocument !== undefined) args.push("--baseline", baseline);
    const child = spawnSync(process.execPath, [entry, ...args], {
      cwd: repo, encoding: "utf8", windowsHide: true, timeout: 15000,
    });
    assert.ifError(child.error);
    return { ...child, out, summary };
  };

  for (const [i, document] of [null, {}, { hallucination_rate: "0.25" }, { hallucination_rate: 1.1 }].entries()) {
    const result = run("invalid-" + i, document);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Could not read baseline scorecard.*hallucination_rate between 0 and 1, or null/);
    assert.equal(existsSync(result.out), false);
    assert.equal(existsSync(result.summary), false);
  }

  for (const [i, document] of [undefined, { hallucination_rate: null }, { hallucination_rate: 0.25, other: true }].entries()) {
    const result = run("valid-" + i, document);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(result.out, "utf8")).hallucination_rate, null);
    assert.equal(existsSync(result.summary), true);
    if (document !== undefined) assert.match(result.stderr, /within baseline/);
    else assert.doesNotMatch(result.stderr, /within baseline/);
  }
});
