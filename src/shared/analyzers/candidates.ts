// sites-pinned: none - Test-suite reduction removed the bound test.
import { parseGitleaksVersion, parseOsvScannerVersion, parseHadolintVersion, parseActionlintVersion } from "./binaryVersions.js";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { normalizeRepoRelPath } from "../paths.js";
import { tmpdir } from "node:os";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { hashContent } from "../hash.js";
import { isFileMissingError } from "../io/json.js";
import { AUDIT_TOOLS_DIRNAME } from "../io/auditToolsPaths.js";
import { compareCodeUnits } from "../compareCodeUnits.js";
import { readGitPathList } from "../git.js";
import type { AnalyzerInputDiscovery, ExternalAnalyzerCandidate } from "./acquisitionEngine.js";
import {
  detectNodeEcosystem,
  detectPythonEcosystem,
  detectRustEcosystem,
  detectRubyEcosystem,
  detectDockerEcosystem,
  detectGithubActionsEcosystem,
} from "./acquisitionEngine.js";
import type { BinarySpec } from "./binaryAcquisition.js";
import type {
  ExternalAnalyzerParsedItem,
  ExternalAnalyzerParseReport,
} from "./types.js";
import { parseClippy } from "./clippy.js";
import { parseRubocopOutcome } from "./rubocop.js";
import { isRecord } from "../validation/basic.js";
import typeCoverageLock from "./type-coverage-lock.json" with { type: "json" };

/**
 * The value-curated EXTERNAL analyzer candidate registry. This is the only place
 * concrete tools are named; the engine is tool-agnostic. Membership in the
 * DEFAULT set is per-candidate `defaultRun: true` — those run without the
 * per-run consent token; every `defaultRun: false` candidate runs only when the
 * operator supplies the token. The flag on each registry row below is the
 * authoritative roster — this comment enumerates nothing.
 */

// Pinned gitleaks release (own-vs-acquire: acquire the mature tool, pinned for
// reproducibility; the asset is SHA256-verified against the release checksums
// before execution — see binaryAcquisition.ts).
const GITLEAKS_VERSION = "8.21.2";
const GITLEAKS_RELEASE_BASE = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}`;

/** A clean parse that produced exactly these items and dropped nothing. */
function items(parsed: ExternalAnalyzerParsedItem[]): ExternalAnalyzerParseReport {
  return { items: parsed };
}

/**
 * A parse that could not read the payload at all. This is the affirmation that
 * replaces the bare `[]` every parser used to return: an empty item list plus
 * `parse_failed` is what lets the engine classify the run `parse_error` instead of
 * labelling upstream schema drift a clean scan.
 */
function parseFailure(tool: string, cause: string): ExternalAnalyzerParseReport {
  return { items: [], parse_failed: true, note: `${tool}: ${cause}` };
}

/**
 * Look up a release-asset name part (os or cpu) in a per-tool naming table.
 * Every external tool names its assets differently (windows vs macos, x64 vs
 * amd64 vs x86_64), so the TABLES stay per-tool — only the lookup is shared.
 * Absent key ⇒ null ⇒ the tool publishes no asset for that platform/arch.
 */
function lookupAssetPart(
  value: string,
  table: Readonly<Record<string, string>>,
): string | null {
  return Object.prototype.hasOwnProperty.call(table, value)
    ? table[value]
    : null;
}

/** Map Node's platform/arch onto the gitleaks release asset naming. */
function gitleaksAsset(platform: NodeJS.Platform, arch: string): string | null {
  const os = lookupAssetPart(platform, {
    win32: "windows",
    darwin: "darwin",
    linux: "linux",
  });
  const cpu = lookupAssetPart(arch, {
    x64: "x64",
    arm64: "arm64",
    ia32: "x32",
    arm: "armv7",
  });
  if (!os || !cpu) return null;
  const ext = os === "windows" ? "zip" : "tar.gz";
  return `gitleaks_${GITLEAKS_VERSION}_${os}_${cpu}.${ext}`;
}

const GITLEAKS_BINARY: BinarySpec = {
  binaryName: "gitleaks",
  parseVersion: parseGitleaksVersion,
  version: GITLEAKS_VERSION,
  versionProbeArgs: ["gitleaks", "version"],
  assetFor: gitleaksAsset,
  checksumsAsset: `gitleaks_${GITLEAKS_VERSION}_checksums.txt`,
  releaseUrlForAsset: (asset) => `${GITLEAKS_RELEASE_BASE}/${asset}`,
};

/**
 * Parse gitleaks' default JSON report (array of findings, PascalCase fields) into
 * the engine's generic item shape. The raw secret value is NEVER carried through
 * (Secret/Match are dropped) so the persisted artifact cannot leak a credential.
 */
function parseGitleaks(report: string): ExternalAnalyzerParseReport {
  let findings: unknown;
  try {
    findings = JSON.parse(report);
  } catch {
    return parseFailure("gitleaks", "report is not valid JSON");
  }
  if (!Array.isArray(findings)) {
    return parseFailure("gitleaks", "report is not a JSON array of findings");
  }
  return items(findings
    .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object")
    .map((f) => {
      const ruleId = typeof f.RuleID === "string" ? f.RuleID : "secret";
      const file = typeof f.File === "string" ? f.File : "";
      const startLine = typeof f.StartLine === "number" ? f.StartLine : undefined;
      const endLine = typeof f.EndLine === "number" ? f.EndLine : undefined;
      const description =
        typeof f.Description === "string" && f.Description.trim().length > 0
          ? f.Description
          : `Potential secret (${ruleId})`;
      const fingerprint =
        typeof f.Fingerprint === "string" && f.Fingerprint.length > 0
          ? f.Fingerprint
          : `${ruleId}:${file}:${startLine ?? 0}`;
      return {
        id: fingerprint,
        category: "security",
        severity: "high",
        path: file,
        line_start: startLine,
        line_end: endLine,
        summary: description,
        rule: ruleId,
        // NOTE: Secret / Match deliberately omitted so the artifact never carries
        // the raw credential.
        raw: { rule: ruleId, fingerprint, entropy: f.Entropy },
      };
    }));
}

const gitleaksCandidate: ExternalAnalyzerCandidate = {
  id: "gitleaks",
  runner: "binary",
  spec: GITLEAKS_VERSION,
  purpose: "hardcoded secrets and credentials committed to the repo",
  binary: GITLEAKS_BINARY,
  safetyProfile: {
    config_execution: "none",
    network_egress: false,
    version_pinning: "pinned",
  },
  defaultRun: true,
  // Secrets can hide in any repo regardless of ecosystem — always applicable.
  detect: () => true,
  managedReport: true,
  // Direct callers must supply an invocation-owned path; no shared temp fallback.
  buildArgv: (prefix, root, context) => {
    if (!context?.reportPath) throw new Error("gitleaks requires an invocation-owned report path");
    return [
    ...prefix,
    "dir",
    root,
    "--report-format",
    "json",
    "--report-path",
    context.reportPath,
    "--redact=100",
    "--no-banner",
    "--exit-code",
    "0",
    ];
  },
  parse: parseGitleaks,
};

// Retain structured identities, never tool prose or snippets. These tokens are
// diagnostic hints, not instructions or authority to access a file.
function semgrepErrorIdentity(value: unknown, root?: string): string {
  if (!isRecord(value)) return "scan diagnostic";
  const type = Array.isArray(value.type) ? value.type[0] : value.type;
  const kind = type === "PartialParsing" ? "partial parsing"
    : type === "Internal matching error" ? "internal matching error"
    : type === "Parse error" ? "parse error" : "scan diagnostic";
  const rule = typeof value.rule_id === "string" && value.rule_id.length > 0 && value.rule_id.length <= 160
    && !/[^A-Za-z0-9_.-]/.test(value.rule_id)
    ? value.rule_id : undefined;
  const reported = typeof value.path === "string" ? normalizeRepoRelPath(value.path) : "";
  const prefix = root && normalizeRepoRelPath(root).replace(/\/+$/, "") + "/";
  const path = prefix && reported.startsWith(prefix) ? reported.slice(prefix.length) : reported;
  const safePath = path.length <= 180 && path.split("/").every(part =>
    part.length > 0 && part !== "." && part !== ".." && !/[^A-Za-z0-9_.@+-]/.test(part));
  const identity = [rule && "rule " + rule, safePath && "path " + path].filter(Boolean).join(", ");
  return identity ? kind + " (" + identity + ")" : kind;
}

/** Parse semgrep `--json` stdout into generic items. */
function parseSemgrep(stdout: string, root?: string): ExternalAnalyzerParseReport {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout || "{}");
  } catch {
    return parseFailure("semgrep", "output is not valid JSON");
  }
  if (!isRecord(payload)) return parseFailure("semgrep", "output is not a JSON object");
  let scanError: string | undefined;
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const sampleLimit = 8;
    const details = new Map<string, number>();
    let omitted = 0;
    for (const error of payload.errors) {
      const identity = semgrepErrorIdentity(error, root);
      const prior = details.get(identity);
      if (prior !== undefined) details.set(identity, prior + 1);
      else if (details.size < sampleLimit) details.set(identity, 1);
      else omitted += 1;
    }
    const summary = [...details].map(([identity, count]) => count > 1 ? identity + " ×" + count : identity);
    scanError = "semgrep: scan reported " + payload.errors.length + " error(s): " +
      summary.join("; ") + (omitted ? "; " + omitted + " more" : "");
  } else if (payload.errors !== undefined && !Array.isArray(payload.errors)) {
    scanError = "semgrep: output has a malformed errors field";
  }
  if (!Array.isArray(payload.results)) {
    return scanError
      ? { items: [], measurement_failed: true, note: scanError }
      : parseFailure("semgrep", "output has no `results` array");
  }
  const results = payload.results.filter(isRecord);
  const parsed = results.map((r) => {
    const extra = (r.extra ?? {}) as Record<string, unknown>;
    const start = (r.start ?? {}) as Record<string, unknown>;
    const end = (r.end ?? {}) as Record<string, unknown>;
    const checkId = typeof r.check_id === "string" ? r.check_id : "semgrep-rule";
    const sev = typeof extra.severity === "string" ? extra.severity.toLowerCase() : "warning";
    // construction-site: FindingLocation (the semgrep diagnostic mapped to a finding location)
    return {
      id: `${checkId}:${typeof r.path === "string" ? r.path : ""}:${typeof start.line === "number" ? start.line : 0}`,
      category: sev === "error" ? "correctness" : "maintainability",
      severity: sev === "error" ? "high" : sev === "warning" ? "medium" : "low",
      path: typeof r.path === "string" ? r.path : "",
      line_start: typeof start.line === "number" ? start.line : undefined,
      line_end: typeof end.line === "number" ? end.line : undefined,
      summary: typeof extra.message === "string" ? extra.message : checkId,
      rule: checkId,
    };
  });
  const dropped = payload.results.length - results.length;
  const reportedPaths = isRecord(payload.paths) ? payload.paths : undefined;
  const relativePaths = (values: unknown): string[] => {
    if (!Array.isArray(values)) return [];
    const prefix = root && normalizeRepoRelPath(root).replace(/\/+$/, "") + "/";
    return [...new Set(values.flatMap(value => {
      const raw = typeof value === "string" ? value : isRecord(value) ? value.path : undefined;
      if (typeof raw !== "string") return [];
      const normalized = normalizeRepoRelPath(raw);
      const path = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
      return path && !path.startsWith("/") && !/[:\u0000-\u001f]/u.test(path) &&
        !path.split("/").includes("..") ? [path] : [];
    }))].sort();
  };
  return {
    items: parsed,
    ...(reportedPaths ? { reported_coverage: {
      scanned: relativePaths(reportedPaths.scanned), skipped: relativePaths(reportedPaths.skipped),
    } } : {}),
    ...(dropped > 0 ? { dropped_rows: dropped } : {}),
    ...(scanError === undefined ? {} : { measurement_failed: true, note: scanError }),
  };
}

const semgrepCandidate: ExternalAnalyzerCandidate = {
  id: "semgrep",
  runner: "pipx",
  spec: "semgrep==1.187.0",
  bin: "semgrep",
  purpose: "security and correctness anti-patterns via community rule sets (pulls rules from the network)",
  safetyProfile: {
    config_execution: "inert-data",
    network_egress: true,
    version_pinning: "pinned",
  },
  // CONSENT-GATED: pulls rule sets from network and is heavier; only runs with a consent token.
  defaultRun: false,
  detect: (root) => detectPythonEcosystem(root) || detectNodeEcosystem(root),
  // Semgrep's ignore file can omit whole test trees even on a frozen audit
  // snapshot. Keep Git ignores enabled to stay out of ignored dependencies.
  buildArgv: (prefix, root, context) => [
    ...prefix, "--json", "--quiet", "--metrics=off", "--disable-version-check",
    "--x-ignore-semgrepignore-files", "--config", context?.localRules ?? "p/default", root,
  ],
  diagnosticSnippets: false,
  parse: parseSemgrep,
};

/** Parse eslint `-f json` stdout (array of file results) into generic items. */
function parseEslint(stdout: string): ExternalAnalyzerParseReport {
  let files: unknown;
  try {
    files = JSON.parse(stdout || "[]");
  } catch {
    return parseFailure("eslint", "output is not valid JSON");
  }
  if (!Array.isArray(files)) {
    return parseFailure("eslint", "output is not a JSON array of file results");
  }
  const parsed: ExternalAnalyzerParsedItem[] = [];
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const filePath = typeof (file as { filePath?: unknown }).filePath === "string"
      ? (file as { filePath: string }).filePath
      : "";
    const messages = Array.isArray((file as { messages?: unknown }).messages)
      ? ((file as { messages: Record<string, unknown>[] }).messages)
      : [];
    for (const m of messages) {
      const ruleId = typeof m.ruleId === "string" ? m.ruleId : "eslint";
      const line = typeof m.line === "number" ? m.line : undefined;
      parsed.push({
        id: `${ruleId}:${filePath}:${line ?? 0}`,
        category: "maintainability",
        severity: m.severity === 2 ? "medium" : "low",
        path: filePath,
        line_start: line,
        summary: typeof m.message === "string" ? m.message : ruleId,
        rule: ruleId,
      });
    }
  }
  return items(parsed);
}

const eslintCandidate: ExternalAnalyzerCandidate = {
  id: "eslint",
  runner: "npx",
  spec: "eslint@9.39.5",
  purpose: "JS/TS lint findings using the repo's own eslint config",
  safetyProfile: {
    config_execution: "executable",
    network_egress: false,
    version_pinning: "pinned",
  },
  // CONSENT-GATED: needs a repo eslint config to be meaningful; config can execute code.
  defaultRun: false,
  detect: (root) => detectNodeEcosystem(root),
  buildArgv: (prefix, root) => [...prefix, "--format", "json", root],
  parse: parseEslint,
};

/**
 * Parse knip's `--reporter json` stdout — `{ issues: [{ file, exports?, types?,
 * nsExports?, nsTypes?, files?, dependencies? }] }`, each per-type array holding
 * `{ name, line, col }` (grounded against `node_modules/knip/dist/reporters/json.js`
 * in this repo, not guessed). Two signal classes are surfaced: unused *exports*
 * (the four symbol-level types below) and whole-file / dependency dead code
 * (`files` = a module nothing imports; `dependencies` = a manifest entry nothing
 * uses) — the latter is the class the crude low-in-degree `deletion_candidate`
 * graph signal only approximates. Every item is a LEAD, not a confirmed finding:
 * standalone knip cannot see dispatch-table/re-export-alias/dynamic/entrypoint
 * wiring, so it is tagged `external_analyzer_signal` (the same generic seam every
 * candidate uses) and left to the per-file lens subauditor to confirm-or-refute,
 * never merged as a finding directly.
 */
const KNIP_EXPORT_ISSUE_TYPES = ["exports", "types", "nsExports", "nsTypes"] as const;

function parseKnip(stdout: string): ExternalAnalyzerParseReport {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout || "{}");
  } catch {
    return parseFailure("knip", "output is not valid JSON");
  }
  if (!isRecord(payload) || !Array.isArray(payload.issues)) {
    return parseFailure("knip", "output has no `issues` array");
  }
  const issues = payload.issues as Record<string, unknown>[];
  const parsed: ExternalAnalyzerParsedItem[] = [];
  for (const row of issues) {
    const file = typeof row.file === "string" ? row.file : "";
    if (!file) continue;
    for (const issueType of KNIP_EXPORT_ISSUE_TYPES) {
      const symbols = row[issueType];
      if (!Array.isArray(symbols)) continue;
      for (const symbol of symbols) {
        if (!symbol || typeof symbol !== "object") continue;
        const name = typeof (symbol as { name?: unknown }).name === "string"
          ? (symbol as { name: string }).name
          : "unknown";
        const line = typeof (symbol as { line?: unknown }).line === "number"
          ? (symbol as { line: number }).line
          : undefined;
        parsed.push({
          id: `knip-${issueType}:${file}:${name}:${line ?? 0}`,
          category: "maintainability",
          severity: "low",
          path: file,
          line_start: line,
          summary: `knip: unused ${issueType === "types" || issueType === "nsTypes" ? "type" : "export"} '${name}' — unverified against the graph; confirm truly dead or refute as dynamic/entrypoint-only wiring before reporting.`,
          rule: `knip-${issueType}`,
        });
      }
    }
    // Whole-file dead code: a non-empty `files` array on this row means the module
    // itself is imported by nothing. One lead per file (path === the file).
    if (Array.isArray(row.files) && row.files.length > 0) {
      parsed.push({
        id: `knip-files:${file}`,
        category: "maintainability",
        severity: "low",
        path: file,
        summary: `knip: file '${file}' appears unused (nothing imports it) — unverified against the graph; confirm truly dead or refute as a dynamic/entrypoint-only module before reporting.`,
        rule: "knip-files",
      });
    }
    // Unused manifest dependencies: declared in `file` (a package.json) but used
    // nowhere knip can see. One lead per dependency name.
    if (Array.isArray(row.dependencies)) {
      for (const symbol of row.dependencies) {
        if (!symbol || typeof symbol !== "object") continue;
        const name = typeof (symbol as { name?: unknown }).name === "string"
          ? (symbol as { name: string }).name
          : "unknown";
        const line = typeof (symbol as { line?: unknown }).line === "number"
          ? (symbol as { line: number }).line
          : undefined;
        parsed.push({
          id: `knip-dependencies:${file}:${name}`,
          category: "maintainability",
          severity: "low",
          path: file,
          line_start: line,
          summary: `knip: dependency '${name}' declared in '${file}' appears unused — unverified; confirm truly unused or refute as dynamic/optional/peer/tooling usage before reporting.`,
          rule: "knip-dependencies",
        });
      }
    }
  }
  return items(parsed);
}

const knipCandidate: ExternalAnalyzerCandidate = {
  id: "knip",
  runner: "npx",
  spec: "knip@6.34.0",
  purpose: "unused files, dependencies, and exports (leads, not verdicts)",
  safetyProfile: {
    config_execution: "executable",
    network_egress: false,
    version_pinning: "pinned",
  },
  // CONSENT-GATED: needs repo config to avoid noise, config can execute code,
  // and every flag here is an unverified lead (no graph cross-check yet — see
  // docs/backlog.md), not a confirmed finding; same tier as eslint/semgrep.
  defaultRun: false,
  detect: (root) => detectNodeEcosystem(root),
  // No positional/cwd flag needed: the acquisition engine already spawns with
  // cwd = root (runExternalAnalyzer's `run(argv, root)`), and knip discovers
  // project files from its own config/tsconfig relative to cwd.
  buildArgv: (prefix) => [
    ...prefix,
    "--reporter",
    "json",
    "--include",
    "exports,types,nsExports,nsTypes,files,dependencies",
    "--no-exit-code",
  ],
  parse: parseKnip,
};

/**
 * Detect if a repo contains source files that Lizard can analyze.
 * Lizard supports: python, rust, ruby, java, go, cpp, c, kotlin.
 * Returns true if any such sources exist.
 */
/**
 * Non-JS/TS languages lizard covers (the in-tree `computeComplexityMetric` owns
 * JS/TS — one signal source per file class, no double-reporting). SOURCE-based
 * detection: ecosystem markers miss exactly the languages that need lizard most
 * (Java/Go/C/C++/Kotlin have no manifest the ecosystem detectors read), so a
 * bounded repo walk over extensions is the honest applicability signal, and the
 * same walk derives the `-l` filter so the argv can never name a language the
 * repo does not contain.
 */
const LIZARD_LANGUAGE_EXTENSIONS: ReadonlyArray<{ lang: string; exts: readonly string[] }> = [
  { lang: "c", exts: [".c", ".h"] },
  { lang: "cpp", exts: [".cpp", ".cc", ".cxx", ".hpp"] },
  { lang: "go", exts: [".go"] },
  { lang: "java", exts: [".java"] },
  { lang: "kotlin", exts: [".kt", ".kts"] },
  { lang: "python", exts: [".py"] },
  { lang: "ruby", exts: [".rb"] },
  { lang: "rust", exts: [".rs"] },
];

const LIZARD_WALK_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  AUDIT_TOOLS_DIRNAME,
]);
const LIZARD_WALK_MAX_ENTRIES = 5_000;

/**
 * The lizard-supported languages whose sources exist under `root` — a bounded
 * breadth-first walk (entry-capped, common build/dep dirs skipped), sorted for
 * stable argv output. Degrades to [] on any fs error.
 */
function detectedLizardLanguages(root: string): string[] {
  const extToLang = new Map<string, string>();
  for (const { lang, exts } of LIZARD_LANGUAGE_EXTENSIONS) {
    for (const ext of exts) extToLang.set(ext, lang);
  }
  const found = new Set<string>();
  const queue: string[] = [root];
  let seen = 0;
  while (queue.length > 0 && seen < LIZARD_WALK_MAX_ENTRIES) {
    const dir = queue.shift()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen >= LIZARD_WALK_MAX_ENTRIES) break;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || LIZARD_WALK_SKIP_DIRS.has(entry.name)) continue;
        queue.push(join(dir, entry.name));
        continue;
      }
      const dot = entry.name.lastIndexOf(".");
      if (dot < 0) continue;
      const lang = extToLang.get(entry.name.slice(dot).toLowerCase());
      if (lang) found.add(lang);
    }
    if (found.size === LIZARD_LANGUAGE_EXTENSIONS.length) break;
  }
  return [...found].sort();
}

function detectLizardSources(root: string): boolean {
  return detectedLizardLanguages(root).length > 0;
}

/** Deterministic per-process output directory for jscpd's JSON reporter. */
function jscpdReportDir(): string {
  return join(tmpdir(), `audit-tools-jscpd-${process.pid}`);
}

/**
 * jscpd's `--reporters json` writes `jscpd-report.json` inside the directory
 * passed to `--output` (its own naming, not configurable) — this is that path
 * for the per-process output directory above.
 */
function jscpdReportPath(): string {
  return join(jscpdReportDir(), "jscpd-report.json");
}

/**
 * Parse jscpd's JSON reporter output (`{ duplicates: [{ firstFile, secondFile,
 * fragment, lines, ... }] }`) into the engine's generic item shape. Degrades to
 * [] on malformed/empty/missing-'duplicates' input. Never calls
 * normalizeGenericExternalResults — that seam belongs to the audit/adapters
 * normalization path, not to a candidate's own parse function (same as
 * parseKnip/parseEslint/parseSemgrep above).
 */
function parseJscpd(report: string): ExternalAnalyzerParseReport {
  let payload: unknown;
  try {
    payload = JSON.parse(report || "{}");
  } catch {
    return parseFailure("jscpd", "report is not valid JSON");
  }
  if (!isRecord(payload) || !Array.isArray(payload.duplicates)) {
    return parseFailure("jscpd", "report has no `duplicates` array");
  }
  const duplicates = payload.duplicates as Record<string, unknown>[];
  return items(duplicates
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === "object")
    .map((d) => {
      const firstFile = (d.firstFile ?? {}) as Record<string, unknown>;
      const secondFile = (d.secondFile ?? {}) as Record<string, unknown>;
      const path = typeof firstFile.name === "string" ? firstFile.name : "";
      const startLoc = (firstFile.startLoc ?? {}) as Record<string, unknown>;
      const endLoc = (firstFile.endLoc ?? {}) as Record<string, unknown>;
      const startLine = typeof startLoc.line === "number" ? startLoc.line : undefined;
      const endLine = typeof endLoc.line === "number" ? endLoc.line : undefined;
      const otherPath = typeof secondFile.name === "string" ? secondFile.name : "";
      const lines = typeof d.lines === "number" ? d.lines : undefined;
      return {
        id: `jscpd:${path}:${startLine ?? 0}:${otherPath}`,
        category: "maintainability",
        severity: "low",
        path,
        line_start: startLine,
        line_end: endLine,
        summary: `jscpd: duplicate code block (${lines ?? "?"} lines) shared with ${otherPath || "another file"}`,
        rule: "jscpd-duplicate",
      };
    }));
}

const jscpdCandidate: ExternalAnalyzerCandidate = {
  id: "jscpd",
  runner: "npx",
  spec: "jscpd@4.3.0",
  purpose: "copy-pasted/duplicated code blocks across the repo",
  safetyProfile: {
    config_execution: "executable",
    network_egress: false,
    version_pinning: "pinned",
  },
  // Duplication scanner: jscpd uses cosmiconfig which loads .jscpd.js files
  // (executable config). While jscpd supports --config flag, it is unverified
  // whether explicit --config suppresses cosmiconfig discovery of .jscpd.js.
  // Stay gated until verified. Candidate for future promotion if cosmiconfig
  // can be reliably disabled.
  defaultRun: false,
  detect: (root) => detectNodeEcosystem(root),
  buildArgv: (prefix) => [
    ...prefix,
    "--reporters",
    "json",
    "--output",
    jscpdReportDir(),
    "--silent",
    // jscpd globs its positional path (fast-glob), so an absolute root breaks on
    // anything fast-glob reads as syntax: a Windows backslash, or `(` `[` `{` `!`
    // in any directory name above the repo. The engine spawns with cwd = root, so
    // `.` names the root with no glob characters at all; jscpd then reports
    // root-relative paths, which the normalizer accepts as they are.
    ".",
  ],
  reportFile: () => jscpdReportPath(),
  parse: parseJscpd,
};

// Pinned osv-scanner release (own-vs-acquire: acquire the mature Go binary,
// pinned for reproducibility). Distinct from gitleaks in one respect worth
// noting: osv-scanner's release assets ARE the raw executable
// (`osv-scanner_linux_amd64`, `osv-scanner_windows_amd64.exe`) — not an
// archive — so its BinarySpec sets `archived: false` (binaryAcquisition.ts).
const OSV_SCANNER_VERSION = "2.4.0";
const OSV_SCANNER_RELEASE_BASE = `https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}`;

/** Map Node's platform/arch onto the osv-scanner release asset naming. */
function osvScannerAsset(platform: NodeJS.Platform, arch: string): string | null {
  const os = lookupAssetPart(platform, {
    win32: "windows",
    darwin: "darwin",
    linux: "linux",
  });
  // osv-scanner only publishes amd64/arm64 assets (no 32-bit/arm variants).
  const cpu = lookupAssetPart(arch, { x64: "amd64", arm64: "arm64" });
  if (!os || !cpu) return null;
  const ext = os === "windows" ? ".exe" : "";
  return `osv-scanner_${os}_${cpu}${ext}`;
}

const OSV_SCANNER_BINARY: BinarySpec = {
  binaryName: "osv-scanner",
  parseVersion: parseOsvScannerVersion,
  version: OSV_SCANNER_VERSION,
  versionProbeArgs: ["osv-scanner", "--version"],
  assetFor: osvScannerAsset,
  checksumsAsset: "osv-scanner_SHA256SUMS",
  releaseUrlForAsset: (asset) => `${OSV_SCANNER_RELEASE_BASE}/${asset}`,
  archived: false,
};

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Parse osv-scanner's `--format json` stdout — grounded against
 * `pkg/models/results.go` (`VulnerabilityResults`) in google/osv-scanner, not
 * guessed: `{ results: [{ source: {path}, packages: [{ package: {name,
 * version}, vulnerabilities: [...], groups: [{ids, max_severity}] }] }] }`.
 * One item per GROUP (osv-scanner's own alias-collapsed dedup unit), not per
 * raw vulnerability id, so CVE/GHSA aliases for the same underlying issue
 * don't fan out into duplicate items.
 */
function parseOsvScanner(stdout: string): ExternalAnalyzerParseReport {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout || "{}");
  } catch {
    return parseFailure("osv-scanner", "output is not valid JSON");
  }
  if (!isRecord(payload) || (payload.results !== null && !Array.isArray(payload.results))) {
    return parseFailure("osv-scanner", "output has no `results` array");
  }
  // `results: null` is the pinned tool's clean no-lockfile form.
  const parsed: ExternalAnalyzerParsedItem[] = [];
  let dropped = 0;
  for (const key of Object.keys(payload)) {
    if (key !== "results" && key !== "experimental_config") dropped++;
  }
  if ("experimental_config" in payload && !isRecord(payload.experimental_config)) dropped++;

  for (const result of payload.results ?? []) {
    if (!isRecord(result) || !isRecord(result.source) || !nonblank(result.source.path) ||
        !Array.isArray(result.packages) || result.packages.length === 0) {
      dropped++;
      continue;
    }
    const sourcePath = result.source.path;
    if (typeof result.source.type !== "string" || !["lockfile", "sbom", "git", "unknown"].includes(result.source.type)) dropped++;
    for (const pkg of result.packages) {
      if (!isRecord(pkg) || !isRecord(pkg.package) || !nonblank(pkg.package.name) ||
          !Array.isArray(pkg.vulnerabilities) || pkg.vulnerabilities.length === 0 ||
          !Array.isArray(pkg.groups) || pkg.groups.length === 0) {
        dropped++;
        continue;
      }
      const pkgName = pkg.package.name;
      const pkgVersion = typeof pkg.package.version === "string" ? pkg.package.version : "";
      if (typeof pkg.package.version !== "string" || !nonblank(pkg.package.ecosystem) ||
          (!nonblank(pkgVersion) && !nonblank(pkg.package.commit)) ||
          pkg.package.deprecated === true || "license_violations" in pkg) dropped++;

      const vulns = new Map<string, Record<string, unknown>>();
      for (const vuln of pkg.vulnerabilities) {
        if (!isRecord(vuln) || !nonblank(vuln.id) || vulns.has(vuln.id)) {
          dropped++;
          continue;
        }
        if (("summary" in vuln && typeof vuln.summary !== "string") ||
            ("details" in vuln && typeof vuln.details !== "string")) dropped++;
        vulns.set(vuln.id, vuln);
      }
      const grouped = new Set<string>();
      for (const group of pkg.groups) {
        if (!isRecord(group) || !Array.isArray(group.ids) || group.ids.length === 0) {
          dropped++;
          continue;
        }
        const ids = group.ids.filter((id): id is string => {
          if (!nonblank(id) || !vulns.has(id) || grouped.has(id)) return false;
          grouped.add(id);
          return true;
        });
        if (ids.length !== group.ids.length) dropped++;
        if (!ids.length) continue;
        // OSV v2.4.0 emits a decimal CVSS score, not a severity label.
        const score = typeof group.max_severity === "string" ? Number(group.max_severity) : NaN;
        if ("max_severity" in group && typeof group.max_severity !== "string") dropped++;
        const severity = Number.isFinite(score) && score > 0 && score <= 10
          ? score >= 7 ? "high" : score >= 4 ? "medium" : "low"
          : "medium";
        const primary = vulns.get(ids[0]);
        const summaryText = nonblank(primary?.summary)
          ? primary.summary
          : typeof primary?.details === "string"
            ? primary.details.slice(0, 200)
            : `known vulnerability in ${pkgName}`;
        parsed.push({
          id: `osv:${ids.join(",")}:${pkgName}@${pkgVersion}`,
          category: "security",
          severity,
          path: sourcePath,
          summary: `osv-scanner: ${pkgName}@${pkgVersion} — ${ids.join(", ")} — ${summaryText}`,
          rule: ids[0],
        });
      }
      dropped += vulns.size - grouped.size; // Vulnerability rows omitted from all groups.
    }
  }
  return { items: parsed, ...(dropped ? { dropped_rows: dropped, note: "osv-scanner output contained unreported or unusable rows" } : {}) };
}

/**
 * The file names osv-scanner 2.4.0 extracts, from its own table
 * (https://github.com/google/osv-scanner/blob/v2.4.0/docs/supported_languages_and_lockfiles.md).
 * Matching is by basename, as osv's extractors match. Two rows of that table are
 * patterns, measured against the 2.4.0 binary with `-L`: .NET's `deps.json` is
 * `<app>.deps.json` (a bare `deps.json` is refused, "could not determine
 * extractor"), and pip's `requirements.txt` also matches a prefixed name
 * (`dev-requirements.txt` is extracted). Gradle's verification metadata is read
 * only at `gradle/verification-metadata.xml`.
 */
const OSV_LOCKFILE_BASENAMES: ReadonlySet<string> = new Set([
  "conan.lock",
  "pubspec.lock",
  "mix.lock",
  "go.mod",
  "cabal.project.freeze",
  "stack.yaml.lock",
  "buildscript-gradle.lockfile",
  "gradle.lockfile",
  "pom.xml",
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "packages.config",
  "packages.lock.json",
  "composer.lock",
  "Pipfile.lock",
  "poetry.lock",
  "pdm.lock",
  "pylock.toml",
  "uv.lock",
  "renv.lock",
  "Gemfile.lock",
  "gems.locked",
  "Cargo.lock",
]);

function isOsvLockfilePath(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return (
    OSV_LOCKFILE_BASENAMES.has(base) ||
    base.endsWith(".deps.json") ||
    base.endsWith("requirements.txt") ||
    path === "gradle/verification-metadata.xml" ||
    path.endsWith("/gradle/verification-metadata.xml")
  );
}

/**
 * The repository's OWN lockfiles: tracked or untracked-but-not-ignored, per the
 * repository's own ignore rules (`git ls-files --cached --others
 * --exclude-standard`), present on disk, in code-unit order.
 *
 * Why not `osv-scanner scan --recursive <root>`: osv-scanner 2.4.0 starts its
 * walk at the FILESYSTEM root (`Starting filesystem walk for root: C:\`) and
 * applies every `.gitignore` it passes on the way down, including those ABOVE
 * the repository. The run snapshot sits under the state directory
 * (`~/.audit-code/snapshots/<id>/tree`), and a `.gitignore` in the home directory
 * listing `.audit-code/` hid the whole tree: exit 128, "No package sources
 * found". `--no-ignore` reaches the snapshot but then scans every ignored
 * directory too (measured: `build/`, `.venv/`; the snapshot links the live
 * tree's ignored dependency and build directories in), attributing vendored and
 * built lockfiles to the repository. An explicit `-L` list is read regardless of
 * any `.gitignore` and names exactly the repository's files.
 */
async function discoverOsvLockfiles(root: string): Promise<AnalyzerInputDiscovery> {
  const listed = await readGitPathList(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (!listed.ok) return listed;
  const paths = [...new Set(listed.paths)]
    .filter((path) => isOsvLockfilePath(path) && existsSync(join(root, path)))
    .sort(compareCodeUnits);
  return { ok: true, paths };
}

const osvScannerCandidate: ExternalAnalyzerCandidate = {
  id: "osv-scanner",
  runner: "binary",
  spec: OSV_SCANNER_VERSION,
  purpose: "known-vulnerable dependency versions (queries the OSV.dev database over the network)",
  binary: OSV_SCANNER_BINARY,
  safetyProfile: {
    config_execution: "none",
    network_egress: true,
    version_pinning: "pinned",
  },
  // CONSENT-GATED: network-dependent (queries the OSV vulnerability database)
  // and heavier than gitleaks — same tier as semgrep/eslint/knip/jscpd.
  defaultRun: false,
  // Ecosystem-agnostic: the input set covers every lockfile kind osv-scanner
  // reads, so no per-ecosystem marker gate is needed (mirrors gitleaks' `() => true`).
  detect: () => true,
  discoverInputs: discoverOsvLockfiles,
  // `-L` per repository lockfile, never `--recursive <root>`: see
  // discoverOsvLockfiles. `--allow-no-lockfiles` makes a repository without one
  // a clean scan (exit 0, `results: null`) instead of exit 128.
  buildArgv: (prefix, _root, context) => {
    if (!context?.inputs) throw new Error("osv-scanner requires its discovered lockfile inputs");
    return [
      ...prefix,
      "scan",
      "--format",
      "json",
      "--allow-no-lockfiles",
      ...context.inputs.flatMap((path) => ["-L", path]),
    ];
  },
  assessScanCompletion: ({ exitCode, version, root, inputPaths, findingPaths, stderr }) => {
    // Tagged v2.4.0 output.md: exit 1 means packages with findings. Its default JSON
    // reports only finding sources. Prove coverage of every requested input
    // from the extractor diagnostics, including inputs with no findings.
    const inputs = new Set(inputPaths?.map(normalizeRepoRelPath));
    const findingSources = new Set(findingPaths);
    const absoluteInputs = new Map([...inputs].map(path => [normalizeRepoRelPath(resolve(root, path)), path]));
    const extracted = new Set<string>();
    let extractCalls: number | undefined;
    const diagnostic = stderr.trim().split(/\r?\n/u).some(line => {
      if (!line || /^Starting filesystem walk for root: (?:[A-Za-z]:[\\/]|\/)$/u.test(line)) return false;
      const end = /^End status: \d+ dirs visited, \d+ inodes visited, (\d+) Extract calls, [\d.hmsnµ]+ elapsed, [\d.hmsnµ]+ wall time$/u.exec(line);
      if (end) {
        if (extractCalls !== undefined) return true;
        extractCalls = Number(end[1]);
        return false;
      }
      if (exitCode === 0 && inputs.size === 0 && line === "No package sources found") return false;
      const extraction = /^Scanned (.+) file and found (\d+) packages$/u.exec(line);
      if (!extraction || (exitCode === 1 && Number(extraction[2]) === 0)) return true;
      const path = normalizeRepoRelPath(extraction[1]);
      const input = inputs.has(path) ? path : absoluteInputs.get(path);
      if (!input || extracted.has(input)) return true;
      extracted.add(input);
      return false;
    });
    if (exitCode === 0 && (diagnostic || findingSources.size > 0)) return "incomplete";
    if (exitCode === 1 && version === OSV_SCANNER_VERSION && !diagnostic && inputs.size > 0 &&
        extractCalls === inputs.size && extracted.size === inputs.size &&
        findingSources.size > 0 && [...findingSources].every(path => extracted.has(path))) {
      return "complete-findings";
    }
    return undefined;
  },
  parse: parseOsvScanner,
};

// ---------------------------------------------------------------------------
// clippy — Rust lints via `cargo clippy --message-format=json` (read-only).
// ---------------------------------------------------------------------------
const clippyCandidate: ExternalAnalyzerCandidate = {
  id: "clippy",
  runner: "cargo",
  // The `cargo` runner prefix is `["cargo", spec]`; spec is the cargo subcommand.
  spec: "clippy",
  purpose: "Rust lint findings (compiles the crate via the cargo toolchain)",
  safetyProfile: {
    config_execution: "none",
    network_egress: false,
    version_pinning: "toolchain-resolved",
  },
  // CONSENT-GATED: compiles the crate (heavier), needs the Rust toolchain.
  defaultRun: false,
  detect: (root) => detectRustEcosystem(root),
  // Read-only: NO `--fix`. `--message-format=json` streams NDJSON diagnostics;
  // clippy's own args go after `--`. The engine spawns with cwd=root so no
  // positional path is needed.
  buildArgv: (prefix) => [...prefix, "--message-format=json", "--quiet"],
  parse: parseClippy,
};

// ---------------------------------------------------------------------------
// rubocop — Ruby lints via `bundle exec rubocop --format json` (read-only).
// ---------------------------------------------------------------------------
const rubocopCandidate: ExternalAnalyzerCandidate = {
  id: "rubocop",
  runner: "bundle",
  // The `bundle` runner prefix is `["bundle", "exec", spec]`.
  spec: "rubocop",
  purpose: "Ruby style and correctness findings using the repo bundle",
  safetyProfile: {
    config_execution: "executable",
    network_egress: false,
    version_pinning: "toolchain-resolved",
  },
  // CONSENT-GATED: needs the project's bundle/ruby toolchain + rubocop config;
  // .rubocop.yml can have require: directives that execute code.
  defaultRun: false,
  detect: (root) => detectRubyEcosystem(root),
  // Read-only: NO `--autocorrect`/`-a`/`-A`. `--format json` → single JSON doc.
  buildArgv: (prefix, root) => [...prefix, "--format", "json", root],
  parse: parseRubocopOutcome,
};

// ---------------------------------------------------------------------------
// hadolint — Dockerfile linter, shipped as a RAW (non-archived) release binary
// (`hadolint-linux-x86_64`, `hadolint-windows-x86_64.exe`, …). Each asset has
// its OWN `<asset>.sha256` checksum file (not a release-wide checksums.txt).
// ---------------------------------------------------------------------------
const HADOLINT_VERSION = "2.14.0";
const HADOLINT_RELEASE_BASE = `https://github.com/hadolint/hadolint/releases/download/v${HADOLINT_VERSION}`;

/** Map Node's platform/arch onto hadolint's release asset naming. */
function hadolintAsset(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "win32") {
    // hadolint publishes only an x86_64 Windows asset.
    return arch === "x64" ? "hadolint-windows-x86_64.exe" : null;
  }
  const os = lookupAssetPart(platform, { darwin: "macos", linux: "linux" });
  const cpu = lookupAssetPart(arch, { x64: "x86_64", arm64: "arm64" });
  if (!os || !cpu) return null;
  return `hadolint-${os}-${cpu}`;
}

const HADOLINT_BINARY: BinarySpec = {
  binaryName: "hadolint",
  parseVersion: parseHadolintVersion,
  version: HADOLINT_VERSION,
  versionProbeArgs: ["hadolint", "--version"],
  assetFor: hadolintAsset,
  // Per-asset checksum file: `<asset>.sha256` holds `<sha256> *<asset>`.
  checksumsAsset: (asset) => `${asset}.sha256`,
  releaseUrlForAsset: (asset) => `${HADOLINT_RELEASE_BASE}/${asset}`,
  // The release asset IS the raw executable — no archive to extract.
  archived: false,
};

/**
 * Parse hadolint's `--format json` stdout — a FLAT array of objects grounded
 * against hadolint's JSON formatter: `[{ file, line, column, code, level,
 * message }]`. Count malformed rows rather than mistaking a partial report
 * for an authoritative clean scan.
 */
// sites-pinned: none - Test-suite reduction removed the bound test.
function parseHadolint(stdout: string): ExternalAnalyzerParseReport {
  let findings: unknown;
  try {
    findings = JSON.parse(stdout);
  } catch {
    return parseFailure("hadolint", "output is not valid JSON");
  }
  if (!Array.isArray(findings)) {
    return parseFailure("hadolint", "output is not a JSON array of diagnostics");
  }
  const parsed: ExternalAnalyzerParsedItem[] = [];
  let incomplete = false;
  for (const row of findings) {
    if (!isRecord(row) || typeof row.file !== "string" || !row.file.trim() ||
        typeof row.code !== "string" || !row.code.trim() ||
        typeof row.message !== "string" || !row.message.trim() ||
        typeof row.line !== "number" || !Number.isSafeInteger(row.line) || row.line < 1 ||
        !["error", "warning", "info", "style"].includes(String(row.level))) continue;
    // A Dockerfile syntax error is useful diagnostic evidence, not a completed rules scan.
    if (row.code === "DL1000") incomplete = true;
    parsed.push({
      id: `hadolint:${row.code}:${row.file}:${row.line}`,
      category: "config_deployment",
      severity: row.level === "error" ? "high" : row.level === "warning" ? "medium" : "low",
      path: row.file,
      line_start: row.line,
      summary: row.message,
      rule: row.code,
    });
  }
  const dropped = findings.length - parsed.length;
  return {
    items: parsed,
    ...(dropped ? { dropped_rows: dropped } : {}),
    ...(incomplete ? { measurement_failed: true, note: "hadolint: Dockerfile syntax prevented rule coverage" } : {}),
  };
}

function explicitHadolintConfig(root: string): string | undefined {
  const config = join(root, ".hadolint.yaml");
  try {
    return lstatSync(config).isFile() ? config : undefined;
  } catch {
    return undefined;
  }
}

// sites-pinned: none - Test-suite reduction removed the bound test.
const hadolintCandidate: ExternalAnalyzerCandidate = {
  id: "hadolint",
  runner: "binary",
  spec: HADOLINT_VERSION,
  purpose: "Dockerfile best-practice violations",
  binary: HADOLINT_BINARY,
  safetyProfile: {
    config_execution: "none",
    network_egress: false,
    version_pinning: "pinned",
  },
  // Fast, safe, pinned Dockerfile linter — member of the default set.
  defaultRun: true,
  detect: (root) => detectDockerEcosystem(root),
  // Preserve ambient discovery without a local explicit config, but don't certify it.
  buildArgv: (prefix, root) => {
    const config = explicitHadolintConfig(root);
    return [...prefix, ...(config ? ["--config", config] : []), "--format", "json", join(root, "Dockerfile")];
  },
  comparisonScope: (root, _context, [binary, ...args] = []) => {
    const config = explicitHadolintConfig(root);
    const dockerfile = join(root, "Dockerfile");
    if (!binary || !isAbsolute(binary) || !config ||
        JSON.stringify(args) !== JSON.stringify(["--config", config, "--format", "json", dockerfile]) ||
        Object.keys(process.env).some(name => /^HADOLINT_/i.test(name)) ||
        !lstatSync(dockerfile).isFile() ||
        // An added file-local ignore can hide a prior finding without repairing it.
        /#\s*(?:hadolint|shellcheck)\b/iu.test(readFileSync(dockerfile, "utf8"))) return undefined;
    return {
      paths: ["Dockerfile"],
      completedFindingsExit: 1,
      configurationFingerprint: hashContent(JSON.stringify([
        "hadolint-explicit-root-dockerfile-v1", hashContent(readFileSync(binary)),
        hashContent(readFileSync(config)), process.platform,
      ])),
    };
  },
  parse: parseHadolint,
};

// ---------------------------------------------------------------------------
// actionlint — GitHub Actions workflow linter, shipped as an ARCHIVED release
// asset (`actionlint_<v>_<os>_<arch>.tar.gz`/`.zip`) + a release-wide
// `actionlint_<v>_checksums.txt`.
// ---------------------------------------------------------------------------
const ACTIONLINT_VERSION = "1.7.12";
const ACTIONLINT_RELEASE_BASE = `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}`;

/** Map Node's platform/arch onto actionlint's release asset naming. */
function actionlintAsset(platform: NodeJS.Platform, arch: string): string | null {
  const os = lookupAssetPart(platform, {
    win32: "windows",
    darwin: "darwin",
    linux: "linux",
  });
  const cpu = lookupAssetPart(arch, {
    x64: "amd64",
    arm64: "arm64",
    ia32: "386",
    arm: "armv6",
  });
  if (!os || !cpu) return null;
  // actionlint does not publish a windows/armv6 asset.
  if (os === "windows" && cpu === "armv6") return null;
  const ext = os === "windows" ? "zip" : "tar.gz";
  return `actionlint_${ACTIONLINT_VERSION}_${os}_${cpu}.${ext}`;
}

const ACTIONLINT_BINARY: BinarySpec = {
  binaryName: "actionlint",
  parseVersion: parseActionlintVersion,
  version: ACTIONLINT_VERSION,
  versionProbeArgs: ["actionlint", "--version"],
  assetFor: actionlintAsset,
  checksumsAsset: `actionlint_${ACTIONLINT_VERSION}_checksums.txt`,
  releaseUrlForAsset: (asset) => `${ACTIONLINT_RELEASE_BASE}/${asset}`,
  // .tar.gz / .zip archive → extract (archived defaults to true; set explicitly).
  archived: true,
};

/**
 * Parse actionlint's `-format '{{json .}}'` stdout — a JSON array grounded
 * against actionlint's template output: `[{ message, filepath, line, column,
 * kind }]`. Rejects missing/malformed output and counts unusable rows.
 */
function parseActionlint(stdout: string): ExternalAnalyzerParseReport {
  let findings: unknown;
  try {
    findings = JSON.parse(stdout);
  } catch {
    return parseFailure("actionlint", "output is not valid JSON");
  }
  if (!Array.isArray(findings)) {
    return parseFailure("actionlint", "output is not a JSON array of diagnostics");
  }
  const parsed: ExternalAnalyzerParsedItem[] = [];
  for (const f of findings) {
    if (!isRecord(f) || typeof f.filepath !== "string" || !f.filepath.trim() ||
        typeof f.message !== "string" || !f.message.trim() ||
        typeof f.kind !== "string" || !f.kind || typeof f.line !== "number" ||
        !Number.isInteger(f.line) || f.line < 1) continue;
    parsed.push({
      id: `actionlint:${f.kind}:${f.filepath}:${f.line}`,
      category: "config_deployment", severity: "medium", path: f.filepath, line_start: f.line,
      summary: f.message, rule: f.kind,
    });
  }
  const dropped = findings.length - parsed.length;
  return { items: parsed, ...(dropped ? { dropped_rows: dropped } : {}) };
}

const ACTIONLINT_WORKFLOW = /^\.github\/workflows\/.+\.ya?ml$/;

async function discoverActionlintWorkflows(root: string): Promise<AnalyzerInputDiscovery> {
  const listed = await readGitPathList(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".github/workflows"]);
  if (!listed.ok) return listed;
  const paths = [...new Set(listed.paths)]
    .filter(path => ACTIONLINT_WORKFLOW.test(path) && existsSync(join(root, path)))
    .sort(compareCodeUnits);
  return paths.length ? { ok: true, paths } : { ok: false, reason: "no repository workflow files to lint" };
}

/** Certify only when the default Go PATH lookup cannot run either optional helper.
 * Presence, ambiguous lookup, or unreadability withholds proof but preserves the
 * ordinary invocation and all of its positive diagnostics. On Windows include
 * cwd and every extension conservatively, rather than guessing PATHEXT behavior. */
function actionlintHasNoHelpers(root: string): boolean {
  if (process.env.PATH === undefined) return false;
  const win = process.platform === "win32";
  if (win && /[\\/:]/.test(process.env.PATHEXT ?? "")) return false;
  const parts = process.env.PATH.split(delimiter).map(dir => win ? dir.replace(/^"(.*)"$/, "$1") : dir);
  // Drive-relative and root-relative entries have process-specific Windows
  // semantics. They are not reliably resolved against the scan cwd by Node.
  if (win && parts.some(dir => /^(?:[A-Z]:(?![/\\])|[/\\](?![/\\]))/i.test(dir))) return false;
  const directories = new Set([root, ...parts.map(dir => resolve(root, dir))]);
  for (const directory of directories) {
    if (win) {
      if (directory.startsWith("\\")) return false; // don't inspect a network search path
      try {
        if (readdirSync(directory).some(name => /^(shellcheck|pyflakes)(\.|$)/i.test(name))) return false;
      } catch (error) {
        if (!isFileMissingError(error)) return false;
      }
    } else {
      for (const helper of ["shellcheck", "pyflakes"]) {
        try { lstatSync(join(directory, helper)); return false; }
        catch (error) { if (!isFileMissingError(error)) return false; }
      }
    }
  }
  return true;
}

function actionlintConfigFingerprint(root: string): string {
  // actionlint project.go/config.go: root requires .git and .github/workflows;
  // auto config chooses .yaml first, then .yml. Absence uses built-in defaults.
  for (const path of [".github/actionlint.yaml", ".github/actionlint.yml"]) {
    const full = join(root, path);
    try {
      if (!lstatSync(full).isFile()) throw new Error("Actionlint config is not a regular file");
      return hashContent(JSON.stringify([path, hashContent(readFileSync(full))]));
    } catch (error) {
      if (!isFileMissingError(error)) throw error;
    }
  }
  return "built-in";
}

const actionlintCandidate: ExternalAnalyzerCandidate = {
  id: "actionlint",
  runner: "binary",
  spec: ACTIONLINT_VERSION,
  purpose: "GitHub Actions workflow errors",
  binary: ACTIONLINT_BINARY,
  safetyProfile: {
    config_execution: "none",
    network_egress: false,
    version_pinning: "pinned",
  },
  // Fast, safe, pinned GitHub Actions workflow linter — member of the default set.
  defaultRun: true,
  detect: (root) => detectGithubActionsEcosystem(root),
  discoverInputs: discoverActionlintWorkflows,
  buildArgv: (prefix, _root, context) => [...prefix, "-format", "{{json .}}", ...(context?.inputs ?? [])],
  comparisonScope: (root, context, [binary, ...args] = []) => {
    const paths = context.inputs;
    if (!binary || !isAbsolute(binary) || !paths?.length || !actionlintHasNoHelpers(root) ||
        !paths.every(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) && lstatSync(join(root, path)).isFile()) ||
        ![".github", ".github/workflows"].every(path => lstatSync(join(root, path)).isDirectory()) ||
        !existsSync(join(root, ".git"))) return undefined;
    return {
      paths,
      completedFindingsExit: 1,
      configurationFingerprint: hashContent(JSON.stringify([
        "actionlint-explicit-workflows-v1", hashContent(readFileSync(binary)), actionlintConfigFingerprint(root),
        "shellcheck-and-pyflakes-absent", args, process.platform,
      ])),
    };
  },
  parse: parseActionlint,
};

// ---------------------------------------------------------------------------
// type-coverage — TypeScript type-coverage ratio reporter via a locked npm install (read-only).
// ---------------------------------------------------------------------------
/** Parse pinned type-coverage's --json-output --detail (zero-based locations). */
function parseTypeCoverage(stdout: string): ExternalAnalyzerParseReport {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout || "{}");
  } catch {
    return parseFailure("type-coverage", "output is not valid JSON");
  }
  const error = isRecord(payload) && typeof payload.error === "string" ? payload.error : "";
  const missingCompilerApi = /^type-coverage needs the TypeScript compiler API \(ts\.createProgram\), which typescript@(\d{1,4}\.\d{1,4}\.\d{1,4}) does not export\./.exec(error);
  const failure = missingCompilerApi
    ? "TypeScript " + missingCompilerApi[1] + " is missing ts.createProgram; use a compatible TypeScript and type-coverage pair"
    : /^param(?:ter|eter) 'project' should be a file or directory\./.test(error)
      ? "project path is not a file or directory"
      : "measurement did not succeed";
  if (!isRecord(payload) || !Array.isArray(payload.details)) {
    if (isRecord(payload) && payload.succeeded === false) {
      return { items: [], measurement_failed: true, note: `type-coverage: ${failure}` };
    }
    return parseFailure("type-coverage", "output has no `details` array");
  }
  const parsed: ExternalAnalyzerParsedItem[] = [];
  let dropped = 0;
  for (const detail of payload.details) {
    if (!isRecord(detail) || typeof detail.filePath !== "string" || !detail.filePath.trim()
      || !Number.isSafeInteger(detail.line) || (detail.line as number) < 0
      || (detail.line as number) >= Number.MAX_SAFE_INTEGER
      || !Number.isSafeInteger(detail.character) || (detail.character as number) < 0) {
      dropped += 1;
      continue;
    }
    const line = (detail.line as number) + 1;
    const text = typeof detail.text === "string" && detail.text.length > 0 ? detail.text : "untyped value";
    parsed.push({
      id: `type-coverage:${detail.filePath}:${line}:${detail.character}`,
      category: "maintainability",
      severity: "low",
      path: detail.filePath,
      line_start: line,
      summary: `type-coverage: '${text}' has an implicit/explicit any — add an explicit type.`,
      rule: "type-coverage-any",
    });
  }
  return {
    items: parsed,
    ...(dropped > 0 ? { dropped_rows: dropped } : {}),
    ...(payload.succeeded === false ? {
      measurement_failed: true,
      note: `type-coverage: ${failure}`,
    } : {}),
  };
}

// sites-pinned: none - Test-suite reduction removed the bound test.
const typeCoverageCandidate: ExternalAnalyzerCandidate = {
  id: "type-coverage",
  runner: "npx",
  spec: "type-coverage@2.29.7",
  // A top-level npx peer pin does not bind TypeScript resolution inside
  // type-coverage-core. Keep the full tested graph, including both, in the lock.
  npmLock: { lock: typeCoverageLock, entrypoint: "node_modules/type-coverage/bin/type-coverage" },
  purpose: "per-file TypeScript any-coverage gaps",
  safetyProfile: {
    config_execution: "inert-data",
    network_egress: false,
    version_pinning: "pinned",
  },
  // Source config is inert, but acquiring the transitive npm tree requires consent.
  defaultRun: false,
  detect: (root) => detectNodeEcosystem(root),
  // Override package.json write settings with boolean false (minimist --no-*).
  // Preserve project thresholds/strictness; run with cwd=root for tsconfig discovery.
  buildArgv: (prefix) => [
    ...prefix, "--json-output", "--detail", "--no-update", "--no-update-if-higher",
    "--no-history-file", "--no-cache",
  ],
  diagnosticSnippets: false,
  parse: parseTypeCoverage,
};

// ---------------------------------------------------------------------------
// lizard — Multi-language complexity metrics via pipx (read-only).
// ---------------------------------------------------------------------------
/**
 * Parse a line of CSV, handling quoted fields that may contain commas.
 * CSV format: "NLOC,CCN,Token,PARAM,Length,Location,File,Function"
 * Only the pinned single-line dialect is supported: quotes enclose whole fields
 * and internal quotes are doubled. Other quote placement is rejected.
 */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let closedQuote = false;
  // A CR belongs to the row terminator, not a quoted-field suffix.
  if (line.endsWith("\r")) line = line.slice(0, -1);

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const nextChar = line[i + 1];

    // After a closing quote only a separator (or end of row) is valid.
    if (closedQuote && char !== ",") return [];
    if (char === '"') {
      if (!inQuotes && current.length > 0) return [];
      if (inQuotes && nextChar === '"') {
        // Escaped quote: add one quote and skip the next
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
        closedQuote = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      // Field separator (only when not inside quotes)
      fields.push(current.trim());
      current = "";
      closedQuote = false;
    } else {
      current += char;
    }
  }

  // An unterminated quoted field is malformed, never a usable metric row.
  if (inQuotes) return [];
  // Add the last field
  fields.push(current.trim());
  return fields;
}

/**
 * Parse pinned Lizard CSV, which is headerless unless verbose output is enabled.
 * Preserve the eight-column legacy fixtures and the pinned eleven-column header;
 * malformed rows are reported as degradation, never silently treated as clean.
 */
function parseLizard(stdout: string): ExternalAnalyzerParseReport {
  if (!stdout || stdout.trim().length === 0) {
    return items([]);
  }
  const lines = stdout.trim().split("\n");
  const parsed: ExternalAnalyzerParsedItem[] = [];
  // A row the CSV shape does not fit is COUNTED, not silently discarded: a schema
  // drift that drops every row must not be reportable as a clean scan.
  let droppedRows = 0;
  const legacyHeader = ["nloc", "ccn", "token", "param", "length", "location", "file", "function"];
  const pinnedHeader = [...legacyHeader, "long_name", "start", "end"];
  // Default output starts with data. Skip only a recognized first-row header.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    // Parse CSV line, handling quoted fields with embedded commas
    const parts = parseCsvLine(line);
    if (i === 0 && [legacyHeader, pinnedHeader].some((header) =>
      parts.length === header.length && parts.every((caption, index) => caption.toLowerCase() === header[index]),
    )) continue;
    if (parts.length < 8 || ![parts[0], parts[1], parts[3]].every((value) => /^\d+$/.test(value))) {
      droppedRows += 1;
      continue;
    }
    const nloc = parseInt(parts[0], 10);
    const ccn = parseInt(parts[1], 10);
    const param = parseInt(parts[3], 10);
    const file = parts[6] || "";
    const func = parts[7] || "unknown";
    if (!file) {
      droppedRows += 1;
      continue;
    }
    // Emit leads for complexity overages: CCN > 10, NLOC > 200, PARAM > 5
    const issues: Array<{ rule: string; threshold: number; actual: number }> = [];
    if (ccn > 10) issues.push({ rule: "lizard-ccn", threshold: 10, actual: ccn });
    if (nloc > 200) issues.push({ rule: "lizard-length", threshold: 200, actual: nloc });
    if (param > 5) issues.push({ rule: "lizard-params", threshold: 5, actual: param });
    for (const issue of issues) {
      parsed.push({
        id: `${issue.rule}:${file}:${func}`,
        category: "maintainability",
        // Threshold bands (leads only, never verdicts): ≥2× the threshold is a
        // stronger lead than a marginal overage.
        severity: issue.actual >= issue.threshold * 2 ? "medium" : "low",
        path: file,
        summary: `lizard: ${func} — ${issue.rule} ${issue.actual} exceeds threshold ${issue.threshold}`,
        rule: issue.rule,
      });
    }
  }
  return { items: parsed, ...(droppedRows > 0 ? { dropped_rows: droppedRows } : {}) };
}

const lizardCandidate: ExternalAnalyzerCandidate = {
  id: "lizard",
  runner: "pipx",
  spec: "lizard==1.17.10",
  bin: "lizard",
  purpose: "oversized/over-complex functions in non-JS/TS languages",
  safetyProfile: {
    config_execution: "none",
    network_egress: false,
    version_pinning: "pinned",
  },
  // Multi-language complexity metrics for non-JS/TS languages — member of the default set.
  // Runs only when non-JS/TS supported languages are detected.
  // Note: Lizard cannot analyze Dockerfiles, so Docker-only repos are excluded.
  defaultRun: true,
  detect: detectLizardSources,
  // Read-only. `--csv` format; the `-l` filter is DERIVED from the same bounded
  // source walk detect() ran, so the argv names exactly the languages the repo
  // contains (JS/TS stay excluded — the in-tree metric owns them).
  buildArgv: (prefix, root) => [
    ...prefix,
    ...detectedLizardLanguages(root).flatMap((language) => ["-l", language]),
    "--csv",
    root,
  ],
  parse: parseLizard,
};

/** The curated external analyzer candidate set. `defaultRun` marks the consent-free default members. */
export const EXTERNAL_ANALYZER_CANDIDATES: ExternalAnalyzerCandidate[] = [
  gitleaksCandidate,
  semgrepCandidate,
  eslintCandidate,
  knipCandidate,
  jscpdCandidate,
  osvScannerCandidate,
  clippyCandidate,
  rubocopCandidate,
  hadolintCandidate,
  actionlintCandidate,
  typeCoverageCandidate,
  lizardCandidate,
];

export {
  gitleaksCandidate,
  semgrepCandidate,
  knipCandidate,
  parseKnip,
  eslintCandidate,
  parseGitleaks,
  GITLEAKS_VERSION,
  jscpdCandidate,
  parseJscpd,
  osvScannerCandidate,
  parseOsvScanner,
  OSV_SCANNER_VERSION,
  clippyCandidate,
  rubocopCandidate,
  hadolintCandidate,
  parseHadolint,
  HADOLINT_VERSION,
  actionlintCandidate,
  parseActionlint,
  ACTIONLINT_VERSION,
  typeCoverageCandidate,
  parseTypeCoverage,
  lizardCandidate,
  parseLizard,
};
