// sites-pinned: none - Test-suite reduction removed the bound test.
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import { z } from "zod";
import {
  hashContent, isFileMissingError, isSha256, resolveWithinRoot,
  runTrackedAsync, stableStringify, writeJsonFile,
} from "audit-tools/shared";
import { errorMessage } from "../../shared/io/json.js";
import { resolveExecutableFile } from "../../shared/tooling/resolveExecutable.js";
import { reviewerCbmCacheDirectory } from "../io/reviewerCbmCache.js";

const ENGINE = "codebase-memory-mcp";

const PROJECT = "audit-review";
const MANIFEST = "ready.json";
const FailureMarker = z.strictObject({
  key: z.string().refine(isSha256), reason: z.string().min(1).max(400),
});
interface SourceFile { path: string; fingerprint: string }
export const ReviewerCbmSchema = z.strictObject({
  key: z.string().refine(isSha256), engine: z.literal(ENGINE), build: z.string().refine(isSha256).optional(), version: z.string().optional(),
});
export type ReviewerCbm = z.infer<typeof ReviewerCbmSchema>;
const cacheDirectory = async (graphIndex: string, key: string) => join(await reviewerCbmCacheDirectory(join(dirname(graphIndex), "..")), key);

function executable(): string | null {
  const configured = process.env.AUDIT_TOOLS_CBM_BIN;
  if (configured !== undefined) {
    return isAbsolute(configured) && (process.platform !== "win32" || /\.exe$/iu.test(configured)) ? configured : null;
  }
  // PATH discovery is deterministic and never searches the reviewed workspace.
  return resolveExecutableFile(process.platform === "win32" ? ENGINE + ".exe" : ENGINE, { cwd: dirname(process.execPath) });
}

async function executableBuild(binary: string): Promise<string> {
  const resolved = await realpath(binary).catch(() => { throw new Error("Codebase Memory executable was not found."); });
  const file = await stat(resolved, { bigint: true });
  if (!file.isFile()) throw new Error("Codebase Memory executable is not a regular file.");
  // Invalidate an index when the installed tool changes, even if its label stays "dev".
  // Use file identity rather than reading the executable on every graph query.
  return hashContent(JSON.stringify([resolved, ...[file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String)]));
}

export function codebaseMemoryFailureDetail(stderr: string, status: number | null, processError: boolean): string {
  if (/secure CLI coordination|CBM daemon could not start/iu.test(stderr)) {
    return "local Codebase Memory daemon could not start or coordinate. Check the current host's daemon capability and private runtime directory. Retry on a host already authorized for local daemon access, or explicitly record the coverage limitation";
  }
  if (/CLI exact-build admission could not be verified/iu.test(stderr)) {
    return "could not verify local Codebase Memory build admission. Check daemon access and whether another CBM session is active. Retry on a host already authorized for local daemon access, or explicitly record the coverage limitation";
  }
  if (/saved runtime settings/iu.test(stderr)) return "could not load isolated runtime settings";
  return processError ? "process could not complete within the runner bounds" : "exit " + status;
}

async function run(binary: string, home: string, operation: string, args: object, timeout: number): Promise<unknown> {
  const result = await runTrackedAsync([binary, "cli", "--json", operation], {
    cwd: home, timeout, maxBuffer: 1024 * 1024, input: JSON.stringify(args) + "\n",
    env: {
      HOME: home, USERPROFILE: home, XDG_CACHE_HOME: join(home, ".cache"),
      XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "appdata"),
      LOCALAPPDATA: join(home, "localappdata"), TMPDIR: home, TEMP: home, TMP: home,
      ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
    },
  });
  const failure = new Error("Codebase Memory " + operation + " did not return compatible JSON.");
  if (result.status !== 0 || result.error) {
    const detail = codebaseMemoryFailureDetail(result.stderr, result.status, Boolean(result.error));
    throw new Error("Codebase Memory " + operation + " failed: " + detail + ".");
  }
  let raw: unknown;
  try { raw = JSON.parse(result.stdout); } catch { throw failure; }
  const response = z.looseObject({ isError: z.literal(false).optional(), structuredContent: z.unknown() }).safeParse(raw);
  if (!response.success || response.data.structuredContent === undefined) throw failure;
  return response.data.structuredContent;
}

/** Source-only local index. Stage only admitted bytes, never the live workspace,
 * Git metadata, or file links. Remove the staging tree before publishing. */
export async function prepareReviewerCbm(runDir: string, sourceRoot: string, files: readonly SourceFile[], attempt?: string): Promise<{
  indexed?: ReviewerCbm; failure?: string; reusedFailure?: boolean;
}> {
  const binary = executable();
  const configured = process.env.AUDIT_TOOLS_CBM_BIN;
  if (!binary && configured === undefined) return {};
  let build: string | undefined;
  let preflightFailure: string | undefined;
  if (binary) {
    try { build = await executableBuild(binary); }
    catch (error) { preflightFailure = errorMessage(error); }
  } else {
    preflightFailure = "AUDIT_TOOLS_CBM_BIN must name an absolute native executable.";
  }
  const root = await realpath(sourceRoot);
  const key = hashContent(stableStringify({
    engine: ENGINE, root, files, tool: build ? { binary, build } : { unqualified: binary ?? configured },
    ...(attempt === undefined ? {} : { attempt }),
    ...(process.platform === "win32" && { systemRoot: process.env.SystemRoot }),
  }));
  await mkdir(runDir, { recursive: true });
  const cache = await reviewerCbmCacheDirectory(runDir);
  const failurePath = join(cache, "failed.json");
  const meta = build ? ReviewerCbmSchema.parse({ key, engine: ENGINE, build }) : undefined;
  const final = join(cache, key);
  const ready = async () => ReviewerCbmSchema.parse(JSON.parse(await readFile(join(final, MANIFEST), "utf8"))).key === key;
  if (meta) {
    try { if (await ready()) return { indexed: meta }; } catch (error) { if (!isFileMissingError(error)) throw error; }
  }
  try {
    const prior = FailureMarker.safeParse(JSON.parse(await readFile(failurePath, "utf8")));
    if (prior.success && prior.data.key === key) return { failure: prior.data.reason, reusedFailure: true };
  } catch (error) {
    if (!isFileMissingError(error) && !(error instanceof SyntaxError)) throw error;
  }
  const recordFailure = async (reason: string) => {
    const failure = reason.slice(0, 400);
    await mkdir(cache, { recursive: true });
    await writeJsonFile(failurePath, { key, reason: failure });
    return { failure };
  };
  if (!binary || !meta) return recordFailure(preflightFailure ?? "Codebase Memory executable was not qualified.");
  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(join(cache, "build-"));
  const input = join(scratch, "source");
  try {
    if (process.platform === "win32") {
      await Promise.all(["appdata", "localappdata"].map(path => mkdir(join(scratch, path))));
    }
    await mkdir(input);
    for (const file of files) {
      if (file.path.includes("\\") || file.path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
        throw new Error("Unusable path in admitted source index.");
      }
      const source = resolveWithinRoot(root, file.path, { allowRoot: false });
      const target = resolveWithinRoot(input, file.path, { allowRoot: false });
      if (!source || !target || await realpath(source) !== source || !(await lstat(source)).isFile()) {
        throw new Error("Cannot index an aliased or missing admitted source path.");
      }
      const content = await readFile(source);
      if (hashContent(content) !== file.fingerprint) throw new Error("Admitted source changed before graph indexing.");
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { flag: "wx" });
    }
    try {
      const response = z.looseObject({ status: z.literal("indexed") }).safeParse(await run(binary, scratch, "index_repository", {
        repo_path: input, name: PROJECT, mode: "full", doc_candidates: false,
      }, 60_000));
      if (!response.success) throw new Error("Codebase Memory did not confirm that indexing finished.");
      if (files[0]) {
        await queryPage(binary, scratch, { path: files[0].path, symbol: "__audit_tools_empty_probe__", direction: "outbound", detail: "call-sites", limit: 1 });
      }
    } catch (error) {
      return await recordFailure(errorMessage(error));
    }
    await rm(input, { recursive: true, force: true });
    await writeFile(join(scratch, MANIFEST), JSON.stringify(meta) + "\n", { flag: "wx" });
    try { await rename(scratch, final); }
    catch (error) { if (!(await ready().catch(() => false))) throw error; }
    return { indexed: meta };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

type Query = { path: string; symbol?: string; direction: "inbound" | "outbound" | "both";
  detail: "symbols" | "call-sites"; limit: number; cursor?: string };
const answer = z.looseObject({
  columns: z.array(z.string()), rows: z.array(z.array(z.string())),
  has_more: z.boolean().optional(), truncated: z.boolean().optional(), next_cursor: z.string().optional(),
  total: z.number().int().nonnegative().optional(),
});

// Double-quoted literals use JSON escapes; no caller-provided query fragments.
const literal = (value: string) => JSON.stringify(value);
const selector = (node: "a" | "b", q: Query) =>
  "(" + node + ".file_path = " + literal(q.path)
  + (q.symbol ? " AND (" + node + ".qualified_name = " + literal(q.symbol) + " OR " + node + ".name = " + literal(q.symbol) + ")" : "")
  + ")";
const location = (value: string | undefined) => {
  const line = Number(value);
  return Number.isSafeInteger(line) && line > 0 ? line : undefined;
};

type EnclosingCaller = { symbol: string; start_line: number; end_line: number };

/** Attribute only an existing file-level observation, never create a call edge.
 * With no columns for source offsets, overlapping spans and the declaration
 * line are ambiguous. Keep the original CBM file caller in those cases. */
export function rustEnclosingCaller(rows: readonly string[][], path: string, caller: string, line?: number): EnclosingCaller | undefined {
  if (!path.endsWith(".rs") || !caller.endsWith("." + posix.basename(path) + ".__file__") || line === undefined) return;
  const covered: EnclosingCaller[] = [];
  for (const [labels, symbol, file, start, end] of rows) {
    if (file !== path || !symbol || (labels !== '["Function"]' && labels !== '["Method"]')) continue;
    const start_line = location(start), end_line = location(end);
    if (start_line === undefined || end_line === undefined || start_line > end_line) return;
    if (start_line <= line && line <= end_line) covered.push({ symbol, start_line, end_line });
  }
  return covered.length === 1 && covered[0].start_line < line ? covered[0] : undefined;
}

async function queryPage(binary: string, home: string, q: Query, includeRustFileCallers = false) {
  const symbols = q.detail === "symbols";
  const columns = symbols
    ? ["a.name", "a.qualified_name", "a.file_path", "a.start_line", "a.end_line"]
    : ["a.file_path", "b.file_path", "a.qualified_name", "b.qualified_name", "r.line"];
  const filters = symbols ? [selector("a", q)] : [
    ...(q.direction !== "inbound" ? [selector("a", q), ...(includeRustFileCallers && q.symbol && q.path.endsWith(".rs")
      ? ["(a.file_path = " + literal(q.path) + " AND a.name = " + literal(posix.basename(q.path)) + ")"] : [])] : []),
    ...(q.direction !== "outbound" ? [selector("b", q)] : []),
  ];
  const cypher = (symbols ? "MATCH (a)" : "MATCH (a)-[r:CALLS]->(b)") + " WHERE "
    + filters.join(" OR ") + " RETURN " + columns.join(",");
  return queryRows(binary, home, cypher, columns, q.limit, q.cursor);
}

// sites-pinned: none - Test-suite reduction removed the bound test.
async function queryRows(binary: string, home: string, cypher: string, columns: string[], limit: number, cursor?: string) {
  const raw = await run(binary, home, "query_graph", {
    project: PROJECT, format: "json", query: cypher, max_rows: limit, max_output_tokens: 4000,
    ...(cursor && { cursor }),
  }, 20_000);
  return qualifyReviewerCbmPage(raw, columns, limit, cursor);
}

export function qualifyReviewerCbmPage(raw: unknown, columns: string[], limit: number, cursor?: string) {
  const page = answer.safeParse(raw);

  if (!page.success) throw new Error("Codebase Memory query_graph returned an incompatible page schema.");
  const result = page.data;
  if (result.columns.join(",") !== columns.join(",") || result.rows.some(row => row.length !== columns.length) ||
      result.rows.length > limit) {
    throw new Error("Codebase Memory query_graph did not return a usable graph page.");
  }
  // Valid rows are still observations even when a clipped page cannot continue.
  const canContinue = result.has_more === true && Boolean(result.next_cursor && result.next_cursor !== cursor);
  const incomplete = Boolean(result.truncated) || result.has_more === true || (result.has_more === undefined &&
    (Boolean(cursor) || result.rows.length === limit || result.total !== result.rows.length));
  return { columns: result.columns, rows: result.rows, incomplete,
    ...(canContinue ? { next_cursor: result.next_cursor } : {}) };
}

export async function queryReviewerCbm(index: string, meta: ReviewerCbm, allowed: ReadonlySet<string>, q: Query) {
  const binary = executable();
  if (!binary) throw new Error("Codebase Memory is not configured on this host. Use native file links or rebuild the indexed graph on this host.");
  const home = await cacheDirectory(index, meta.key);
  try {
    await access(join(home, MANIFEST));
  } catch (error) {
    if (!isFileMissingError(error)) throw error;
    throw new Error("The Codebase Memory index manifest is missing. Run next-step on the indexing host to rebuild or use native file links.", { cause: error });
  }
  if (meta.build !== await executableBuild(binary)) {
    throw new Error("The installed Codebase Memory build changed or is on a different host. Run next-step on that host to rebuild or use native file links.");
  }
  const result = await queryPage(binary, home, q, true);
  const symbols = q.detail === "symbols";
  let rustSpans: string[][] = [];
  if (!symbols && q.direction !== "inbound" && q.path.endsWith(".rs") && result.rows.some(([from, to, caller, , line]) =>
    from === q.path && allowed.has(from) && allowed.has(to) && caller.endsWith("." + posix.basename(from) + ".__file__") && location(line))) {
    const cols = ["labels(a)", "a.qualified_name", "a.file_path", "a.start_line", "a.end_line"];
    // One bounded lookup of metadata already in the same frozen index. A
    // partial page cannot establish uniqueness; an unsupported optional query
    // must not suppress the original observations.
    const spans = await queryRows(binary, home, "MATCH (a) WHERE " + selector("a", { ...q, symbol: undefined })
      + " RETURN " + cols.join(","), cols, 128).catch(() => undefined);
    if (spans && !spans.incomplete) rustSpans = spans.rows;
  }
  const entries = result.rows.flatMap<
    { name: string; symbol: string; path: string; start_line?: number; end_line?: number } |
    { from: string; to: string; caller: string; callee: string; line?: number; enclosing_caller?: EnclosingCaller }
  >(row => {
    const [a, b, c, d, e] = row as [string, string, string, string, string];
    if (symbols) return c === q.path && allowed.has(c) && (!q.symbol || a === q.symbol || b === q.symbol)
      ? [{ name: a, symbol: b, path: c, start_line: location(d), end_line: location(e) }] : [];
    const hit = (q.direction !== "inbound" && a === q.path) || (q.direction !== "outbound" && b === q.path);
    const symbolMatches = (value: string) => !q.symbol || value === q.symbol || value.endsWith("." + q.symbol);
    const line = location(e);
    const enclosingCaller = a === q.path ? rustEnclosingCaller(rustSpans, a, c, line) : undefined;
    const selected = (q.direction !== "inbound" && a === q.path && (symbolMatches(c) || (enclosingCaller && symbolMatches(enclosingCaller.symbol)))) ||
      (q.direction !== "outbound" && b === q.path && symbolMatches(d));
    return hit && selected && allowed.has(a) && allowed.has(b)
      ? [{ from: a, to: b, caller: c, callee: d, line, ...(enclosingCaller && { enclosing_caller: enclosingCaller }) }] : [];
  });
  return { path: q.path, detail: q.detail, engine: meta.engine, entries,
    coverage: "Indexed observations only; verify against frozen source. A missing row does not prove no symbol or call site exists.",
    ...(result.incomplete && { incomplete: true, limitation: result.next_cursor
      ? "This page is partial. Continue with next_cursor or inspect the frozen source."
      : "This page is partial and cannot continue. Narrow the query or inspect the frozen source." }),
    ...(result.next_cursor && { next_cursor: result.next_cursor }) };
}
