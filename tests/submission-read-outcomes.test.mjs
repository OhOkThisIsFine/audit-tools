import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("unreadable submissions require the operator; only bad JSON needs worker repair", async (t) => {
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  t.after(unregister);
  const { readSubmissionDocument } = await import("../src/shared/submission/submissionClassifier.ts");
  const { diffExpectedSet, EXPECTED_SET_CONTRACT_VERSION } = await import("../src/shared/submission/expectedSubmissions.ts");
  const { scanBoundSubmission } = await import("../src/shared/submission/submissionScan.ts");
  const { SUBMISSION_ISSUE_REMEDY } = await import("../src/shared/submission/hostResultOutcomes.ts");
  const { recoverSubmission } = await import("../src/shared/submission/handRecovery.ts");

  const root = await mkdtemp(join(tmpdir(), "submission-read-outcomes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactsDir = join(root, "artifacts");
  await mkdir(artifactsDir);
  const fixtures = {
    unreadable: { code: "submission_read_failed", check: "result_path", remedy: "operator" },
    malformed: { bytes: "{", code: "submission_malformed", check: "result_json", remedy: "repair" },
    missing: { code: "submission_missing", check: "result_path", remedy: "wait" },
    normal: { bytes: '{"result_id":"normal"}' },
    bom: { bytes: '\uFEFF{"result_id":"bom"}' },
  };

  for (const [lane, fixture] of Object.entries(fixtures)) {
    await t.test(lane, async () => {
      const resultPath = `artifacts/${lane}.json`;
      const path = join(root, resultPath);
      if (lane === "unreadable") await mkdir(path);
      if (fixture.bytes !== undefined) await writeFile(path, fixture.bytes);
      const originalError = lane === "unreadable"
        ? await readFile(path, "utf8").then(() => assert.fail("directory was readable"), (error) => error.message)
        : undefined;
      const observed = await readSubmissionDocument(path);
      const diff = diffExpectedSet({
        contract_version: EXPECTED_SET_CONTRACT_VERSION,
        run_id: "dummy-run",
        entries: [{ submission_id: lane, lane, prompt_sha256: "unused", submission_path: resultPath }],
      }, new Map([[lane, observed]]));

      const scan = await scanBoundSubmission({
        root, artifactsDir, workItemId: lane, resultPath,
        parse: (value) => {
          assert.equal(fixture.code, undefined, "a failed read must not reach the parser");
          assert.deepEqual(value, { result_id: lane });
          return { ok: true, parsed: value };
        },
        resultId: (value) => value.result_id,
        seen: () => {
          assert.equal(fixture.code, undefined, "a failed read must not reach identity acceptance");
          return false;
        },
        messages: {
          missing: () => "result not yet supplied",
          malformed: (detail) => `not JSON: ${detail}`,
          contractInvalid: (detail) => detail,
          duplicate: (id) => `duplicate: ${id}`,
        },
      });

      if (fixture.code === undefined) {
        assert.equal(diff.accepted, 1);
        assert.deepEqual(scan, { ok: true, parsed: { result_id: lane } });
        return;
      }
      assert.equal(diff.accepted, 0);
      const [member] = diff.members;
      assert.equal(member.status, "issue");
      assert.equal(member.issue.code, fixture.code);
      assert.equal(member.issue.submission_path, resultPath);
      assert.equal(scan.ok, false);
      assert.equal(scan.issue.code, fixture.code);
      assert.equal(scan.issue.check, fixture.check);
      assert.equal(scan.issue.result_path, resultPath);
      assert.equal(SUBMISSION_ISSUE_REMEDY[scan.issue.code], fixture.remedy);

      if (originalError !== undefined) {
        assert.deepEqual(observed, { kind: "read_failed", detail: originalError });
        assert.ok(member.issue.message.includes(originalError));
        assert.ok(member.issue.message.includes(resultPath));
        assert.match(member.issue.message, /operator/);
        assert.ok(scan.issue.message.includes(originalError));
        assert.ok(scan.issue.message.includes(resultPath));

        const before = await readdir(artifactsDir);
        const recovery = await recoverSubmission(
          { root, artifactsDir, runId: "dummy-run", submissionId: lane, fromPath: path },
          () => assert.fail("an unreadable recovery payload must not reach validation"),
        );
        assert.equal(recovery.ok, false);
        assert.equal(recovery.issue.code, fixture.code);
        assert.ok(recovery.issue.message.includes(path));
        assert.ok(recovery.issue.message.includes(originalError));
        assert.deepEqual(await readdir(artifactsDir), before);
      }
    });
  }
});
