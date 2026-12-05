// A6 — regenerate the worker-facing JSON schemas from their zod sources.
//
//   node --import tsx/esm scripts/audit/generate-schemas.mjs
//
// The committed schemas under `schemas/` are GENERATED artifacts; edit the zod
// sources in src/audit/contracts/workerSchemas.ts (or the base contracts they
// derive from) and rerun this. The contract-sites check refuses drift from this writer.

// sites-pinned: none - check:contract-sites compares the committed schemas to these exact outputs.
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardArgv } from "../shared/argvGuard.mjs";
import { isScriptEntry } from "../shared/primitives.mjs";
import {
  WORKER_SCHEMA_SOURCES,
  renderWorkerJsonSchema,
} from "../../src/audit/contracts/workerSchemas.ts";

// One byte representation for the writer and the read-only verifier.
export function* workerSchemaOutputs() {
  for (const filename of Object.keys(WORKER_SCHEMA_SOURCES)) {
    yield { filename, text: JSON.stringify(renderWorkerJsonSchema(filename), null, 2) + "\n" };
  }
}

if (isScriptEntry(import.meta.url, process.argv)) {
  const args = guardArgv(process.argv.slice(2), {
    name: "generate-schemas",
    usage: "node --import tsx/esm scripts/audit/generate-schemas.mjs [--output-dir <existing-directory>]",
    values: ["--output-dir"],
  });
  const schemasDir = args.get("--output-dir") ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas");
  for (const { filename, text } of workerSchemaOutputs()) {
    const dest = join(schemasDir, filename);
    await writeFile(dest, text, "utf8");
    process.stdout.write(`wrote ${dest}\n`);
  }
}
