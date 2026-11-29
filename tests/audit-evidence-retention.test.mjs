import { artifactNameForId, isCanonicalResultFilename } from "../dist/shared/io/artifactName.js";
import { readJsonStringScalar, readJsonStringScalarChunks } from "../dist/shared/io/json.js";
import {
  FRICTION_CAPTURE_SCHEMA_VERSION, frictionCaptureDir, frictionCapturePath, frictionCaptured,
} from "../dist/shared/io/frictionCapture.js";
import {
  appendFrictionUnderLock, findFrictionRecordsByRunLink, frictionLockPath,
} from "../dist/shared/friction/frictionRecord.js";
import { collectTriageSubjects } from "../dist/shared/friction/triage.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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


test("canonical result names recognize both emitted forms, not suffix lookalikes", () => {
  for (const extension of ["json", "inline-result.json"]) {
    for (const id of ["a:short", "...", "-", "X".repeat(79) + "_end", "a".repeat(80)]) {
      assert.equal(isCanonicalResultFilename(artifactNameForId(id, extension)), true, id);
    }
  }
  const h = "012345abcdef";
  for (const name of [
    "dir/stem_" + h + ".json", "dir\\stem_" + h + ".json", "_" + h + ".json",
    "_stem_" + h + ".json", "stem?_" + h + ".json", "stem__" + h + ".json",
    "a".repeat(81) + "_" + h + ".json", "stem_" + h.toUpperCase() + ".json",
    "stem_012345abcdeg.json", "stem_012345abcde.json", "stem_" + h + ".task.json",
    "stem_" + h + ".JSON", "stem_" + h + ".json\n",
  ]) assert.equal(isCanonicalResultFilename(name), false, name);
});

test("scalar readers reject blank array segments and retain literal object keys", async t => {
  const path = join(await temp(t), "scalars.json");
  await fs.writeFile(path, JSON.stringify({ arr: ["first", "second"], "": "blank", " ": "space" }));
  for (const [segments, expected] of [
    [["arr", "0"], "first"], [["arr", "1"], "second"], [[""], "blank"], [[" "], "space"],
    [["arr", ""], undefined], [["arr", " \t"], undefined], [["arr", "2"], undefined],
    [["arr", "-1"], undefined], [["arr", "1.5"], undefined], [["arr", "9007199254740992"], undefined],
    [["arr", "__proto__"], undefined], [["constructor"], undefined],
  ]) {
    assert.equal(await readJsonStringScalar(path, segments), expected, JSON.stringify(segments));
    const chunks = [];
    for await (const chunk of readJsonStringScalarChunks(path, segments, 2)) chunks.push(chunk);
    assert.equal(chunks.length ? chunks.join("") : undefined, expected, JSON.stringify(segments));
  }
});

test("friction migration preserves exact legacy identity and bytes without addressing devices", async t => {
  const root = await temp(t);
  const dir = frictionCaptureDir(root);
  await fs.mkdir(dir);
  const related = { dispatch_run_ids: ["shared"] };
  const fixture = (run_id, id) => JSON.stringify({
    schema_version: FRICTION_CAPTURE_SCHEMA_VERSION,
    tool: "audit-code", run_id, captured_at: "2026-01-01T00:00:00Z",
    frictions: [{ id, note: id }], step_run_ids: [], ...related,
  });
  const fixtures = [["_43ON.json", "CON"], ["MiXeD.json", "MiXeD"], ["Foreign.json", "Wrong"]];
  for (const [name, id] of fixtures) await fs.writeFile(join(dir, name), fixture(id, id));

  const ids = ["", "_", "CON", "Con", "_43ON", "MiXeD", "mixed", "..", "~2-run",
    "x".repeat(200) + "A", "x".repeat(200) + "a", "\ud800", "\ud801", "\ufffd"];
  for (const [pathFor, old] of [[frictionCapturePath, "_43ON.json"], [frictionLockPath, "_43ON.lock"]]) {
    const names = ids.map(id => basename(pathFor(root, id)).toLowerCase());
    assert.equal(new Set(names).size, ids.length);
    assert.ok(names.every(name => name.startsWith("~2-") && name.length <= 185));
    assert.ok(!names.includes(old.toLowerCase()));
  }

  const originalReaddir = fs.readdir;
  let sawListing = false;
  let addressedReserved = false;
  t.mock.method(fs, "readdir", async (path, ...args) => {
    const result = await originalReaddir(path, ...args);
    if (path !== dir) return result;
    sawListing = true;
    // Advertise a reserved leaf without actually addressing it on any platform.
    return [...result, "CON.json"];
  });
  for (const name of ["lstat", "stat", "readFile", "writeFile", "unlink", "access", "rename", "utimes"]) {
    const original = fs[name];
    t.mock.method(fs, name, async (path, ...args) => {
      if (typeof path === "string" && /^con\.(?:json|lock)(?:\.|$)/i.test(basename(path))) {
        addressedReserved = true;
        throw new Error("reserved device pathname addressed");
      }
      return original(path, ...args);
    });
  }
  syncBuiltinESMExports();
  try {
    for (const id of ["MiXeD", "CON"]) {
      assert.equal(await frictionCaptured(root, id), true);
      assert.deepEqual((await collectTriageSubjects(root, id)).map(s => s.id), [id]);
    }
    for (const id of ["Con", "Foreign", "mixed"]) {
      assert.equal(await frictionCaptured(root, id), false);
      assert.deepEqual(await collectTriageSubjects(root, id), []);
    }
    await assert.rejects(fs.access(frictionCapturePath(root, "MiXeD")), { code: "ENOENT" });
    const append = id => appendFrictionUnderLock(root, id, record => ({
      ...record, frictions: [...record.frictions, { id: "new", note: "new" }],
    }));
    assert.deepEqual((await append("Con")).frictions.map(f => f.id), ["new"]);
    assert.deepEqual((await append("MiXeD")).frictions.map(f => f.id), ["MiXeD", "new"]);
    assert.deepEqual((await append("CON")).frictions.map(f => f.id), ["CON", "new"]);
    for (const [name, id] of fixtures) assert.equal(await fs.readFile(join(dir, name), "utf8"), fixture(id, id));
    const rollup = await findFrictionRecordsByRunLink(root, related);
    assert.deepEqual(rollup.map(r => [r.run_id, r.path]),
      ["CON", "MiXeD"].map(id => [id, frictionCapturePath(root, id)]));
    assert.ok(sawListing);
    assert.equal(addressedReserved, false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
