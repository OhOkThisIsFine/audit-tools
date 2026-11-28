import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { quarantineSubmissionFile } from "../dist/audit/cli/foldTransaction.js";
import {
  appendSubmissionEvent,
  readSubmissionLedger,
  SUBMISSION_LEDGER_EVENT_CONTRACT_VERSION,
  submissionLedgerPath,
} from "../dist/shared/submission/submissionLedger.js";

async function temp(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "audit-evidence-retention-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

const syntheticBytes = Buffer.from([0x7b, 0xc3, 0x28, 0xff, 0x0a, 0x7d]);

async function quarantineFixture(t, exercise) {
  const root = await temp(t);
  const source = join(root, "source.json");
  await fs.writeFile(source, syntheticBytes);
  const { rename, unlink } = fs;
  try {
    await exercise(root, source, rename, unlink);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const fault = code => Object.assign(new Error("fixture I/O failure"), { code });

test("direct quarantine move preserves all bytes and consumes the source", async t => {
  await quarantineFixture(t, async (root, source) => {
    const outcome = await quarantineSubmissionFile(root, source, "review");
    assert.equal(outcome.sourceSurvived, false);
    assert.deepEqual(await fs.readFile(outcome.quarantinePath), syntheticBytes);
    await assert.rejects(fs.access(source), { code: "ENOENT" });
  });
});

test("quarantine fallback publishes all bytes before attempting unlink", async t => {
  await quarantineFixture(t, async (root, source, rename, unlink) => {
    let destination;
    let reachedUnlink = false;
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === source) {
        destination = to;
        throw fault("EXDEV");
      }
      return rename(from, to);
    });
    t.mock.method(fs, "unlink", async path => {
      if (path !== source) return unlink(path);
      assert.deepEqual(await fs.readFile(destination), syntheticBytes);
      assert.deepEqual(await fs.readFile(source), syntheticBytes);
      reachedUnlink = true;
      throw fault("EACCES");
    });
    syncBuiltinESMExports();
    const outcome = await quarantineSubmissionFile(root, source, "review");
    assert.ok(reachedUnlink);
    assert.ok(destination);
    assert.deepEqual(outcome, { quarantinePath: destination, sourceSurvived: true });
    assert.deepEqual(await fs.readFile(destination), syntheticBytes);
    assert.deepEqual(await fs.readFile(source), syntheticBytes);
  });
});

test("quarantine fallback consumes the source after successful publication", async t => {
  await quarantineFixture(t, async (root, source, rename) => {
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === source) throw fault("EXDEV");
      return rename(from, to);
    });
    syncBuiltinESMExports();
    const outcome = await quarantineSubmissionFile(root, source, "review");
    assert.equal(outcome.sourceSurvived, false);
    assert.deepEqual(await fs.readFile(outcome.quarantinePath), syntheticBytes);
    await assert.rejects(fs.access(source), { code: "ENOENT" });
  });
});

test("quarantine fallback failure publishes no path and never removes the source", async t => {
  await quarantineFixture(t, async (root, source, rename, unlink) => {
    let destination;
    let attemptedPublication = false;
    let attemptedSourceUnlink = false;
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === source) {
        destination = to;
        throw fault("EXDEV");
      }
      if (to === destination) {
        attemptedPublication = true;
        throw fault("ENOSPC");
      }
      return rename(from, to);
    });
    t.mock.method(fs, "unlink", async path => {
      if (path === source) attemptedSourceUnlink = true;
      return unlink(path);
    });
    syncBuiltinESMExports();
    assert.deepEqual(await quarantineSubmissionFile(root, source, "review"), {
      quarantinePath: null,
      sourceSurvived: true,
    });
    assert.ok(attemptedPublication);
    assert.equal(attemptedSourceUnlink, false);
    assert.deepEqual(await fs.readFile(source), syntheticBytes);
    assert.deepEqual(await fs.readdir(join(root, "quarantine")), []);
  });
});

const event = (submission_id, kind) => ({
  contract_version: SUBMISSION_LEDGER_EVENT_CONTRACT_VERSION,
  run_id: "sample-run",
  submission_id,
  lane: "sample-lane",
  kind,
  recorded_at: "2026-11-28T12:00:00.000Z",
});

test("ledger delimits but preserves a torn tail and reads the next event", async t => {
  const root = await temp(t);
  const ledger = submissionLedgerPath(root);
  await fs.mkdir(dirname(ledger), { recursive: true });
  const history = Buffer.from([0x7b, 0xff, 0x22]);
  await fs.writeFile(ledger, history);
  const next = event("new", "accepted");
  await appendSubmissionEvent(root, next);
  assert.deepEqual(await fs.readFile(ledger), Buffer.concat([history, Buffer.from("\n" + JSON.stringify(next) + "\n")]));
  const read = await readSubmissionLedger(root);
  assert.deepEqual(read.events, [next]);
  assert.deepEqual(read.dropped, [{ line: 1, reason: "unparsable" }]);
});

test("ledger avoids blank lines and keeps complete unterminated events", async t => {
  const previous = event("old", "expected");
  const next = event("new", "accepted");
  const complete = JSON.stringify(previous);
  for (const [title, history, separator] of [
    ["missing", null, ""],
    ["empty", "", ""],
    ["LF-terminated", complete + "\n", ""],
    ["CRLF-terminated", complete + "\r\n", ""],
    ["unterminated", complete, "\n"],
  ]) {
    await t.test(title, async sub => {
      const root = await temp(sub);
      const ledger = submissionLedgerPath(root);
      if (history !== null) {
        await fs.mkdir(dirname(ledger), { recursive: true });
        await fs.writeFile(ledger, history);
      }
      await appendSubmissionEvent(root, next);
      assert.equal(await fs.readFile(ledger, "utf8"), (history ?? "") + separator + JSON.stringify(next) + "\n");
      const read = await readSubmissionLedger(root);
      assert.deepEqual(read.events, history ? [previous, next] : [next]);
      assert.deepEqual(read.dropped, []);
    });
  }
});
