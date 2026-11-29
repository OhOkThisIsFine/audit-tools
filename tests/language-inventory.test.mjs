import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildRepoManifestFromFs } from "../dist/audit/extractors/fsIntake.js";
import { sqlAnalyzer } from "../dist/audit/extractors/analyzers/sql.js";

test("intake disambiguates common extensions without claiming a SQL dialect", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-language-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [
    ["example.php", "<?php function example() {}", "php"],
    ["legacy.PHP", "\ufeff<?hh\nfunction example(): void {}", "hack"],
    ["typed.hack", "<?hh\n", "hack"],
    ["main.rs", "fn main() {}", "rust"],
    ["raw.rs", 'const EXAMPLE: &str = r#"\n#pragma rs java_package_name(example.app)\n"#;', "rust"],
    ["comment.rs", "/*\n#pragma rs java_package_name(example.app)\n*/\nfn main() {}", "rust"],
    ["nested.rs", "/* /* inner */\n#pragma rs java_package_name(example.app)\n*/\nfn main() {}", "rust"],
    ["filter.rs", "#pragma version(1)\n#pragma rs java_package_name(example.app)", "renderscript"],
    ["filter.rsh", "#pragma version(1)", "renderscript"],
    ["install.SQL", "SELECT 1;", "sql"],
    ["extension.sql.in", "SELECT '@VERSION@';", "sql"],
    ["text.sql.in.bak", "SELECT 1;", null],
  ];
  await Promise.all(files.map(([name, content]) => writeFile(join(root, name), content)));
  const expected = Object.fromEntries(files.filter(([, , language]) => language).map(([name, , language]) => [name, language]));
  for (const options of [{}, { hash_files: true }, { hash_files: true, max_file_size_bytes: 1 }]) {
    const manifest = await buildRepoManifestFromFs({ root, ...options });
    const languages = Object.fromEntries(manifest.files.map(file => [file.path, file.language]));
    for (const [name, language] of Object.entries(expected)) assert.equal(languages[name], language, name);
  }
  assert.equal(sqlAnalyzer.supports("queries\\install.SQL"), true);
  assert.equal(sqlAnalyzer.supports("queries/extension.sql.in"), true);
  assert.equal(sqlAnalyzer.supports("queries/text.sql.in.bak"), false);
});
