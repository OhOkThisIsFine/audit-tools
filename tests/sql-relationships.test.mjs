import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sqlAnalyzer } from "../dist/audit/extractors/analyzers/sql.js";

test("SQL edges use uniquely matching source files, not migrations or literal text", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-sql-relationships-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    "definition.sql.in": `CREATE OR REPLACE FUNCTION plan(integer) RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;
      CREATE FUNCTION "App"."DoIt"() RETURNS int AS $f$ SELECT 1 $f$ LANGUAGE sql;
      CREATE FUNCTION shared() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;
      CREATE TABLE core.parent (id integer PRIMARY KEY);`,
    "module--0.1--0.2.sql": "CREATE FUNCTION plan(integer) RETURNS int; CREATE FUNCTION removed() RETURNS integer;",
    "db/migrations/001.sql": "CREATE FUNCTION plan(integer) RETURNS int; CREATE FUNCTION removed() RETURNS integer;",
    "separate.sql": "CREATE FUNCTION shared() RETURNS int;",
    "calls.sql": `SELECT plan(2); SELECT plan(3); SELECT "App"."DoIt"(); SELECT app.doit();
      SELECT shared(); SELECT removed(); SELECT ghost(); SELECT oracle_only(); CREATE TABLE child (parent integer REFERENCES core.parent(id));`,
    "literals.sql": `-- SELECT plan();
      /* nested /* SELECT plan(); */ SELECT plan(); */
      SELECT 'SELECT plan();';
      SELECT E'example\\' SELECT plan();';
      DO $body$ BEGIN PERFORM plan(2); END; $body$;
      /* CREATE FUNCTION ghost() RETURNS int; */
      CREATE FUNCTION oracle_only() RETURN int;`,
  };
  for (const [path, content] of Object.entries(files)) {
    const dest = join(root, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
  assert(sqlAnalyzer.supports("definition.SQL.IN"));
  const { edges } = await sqlAnalyzer.analyze(Object.keys(files), { root });
  assert.equal(edges.length, 3);
  assert(edges.every(edge => edge.from === "calls.sql" && edge.to === "definition.sql.in"));
  assert.equal(edges.filter(edge => edge.kind === "sql-function-reference").length, 2);
  assert.equal(edges.filter(edge => edge.kind === "sql-foreign-key-reference").length, 1);
  assert(edges.some(edge => edge.reason.includes('"App"."DoIt"')));
  assert(edges.some(edge => edge.reason.includes('"plan"')));
});
