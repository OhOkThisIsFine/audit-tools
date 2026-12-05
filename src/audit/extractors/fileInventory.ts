// sites-pinned: none - Test-suite reduction removed the bound test.
import type { RepoManifest } from "../types.js";
import { normalizeExtractorPath } from "./pathPatterns.js";
import { LANGUAGE_BY_EXTENSION } from "./languageMap.generated.js";
import { compareCodeUnits } from "../../shared/compareCodeUnits.js";

export interface InventoryInputFile {
  path: string;
  size_bytes: number;
  hash?: string;
  normalized_hash?: string;
  language_hint?: "hack" | "renderscript";
}

// The generated linguist map resolves a few common extensions to obscure
// languages that outrank the everyday one (".md" -> GCC machine description,
// ".yml"/".yaml" -> MiniYAML). These overrides win over the generated map so the
// file inventory does not mislabel ordinary docs/config. Keep this list small
// and limited to extensions whose generated mapping is demonstrably wrong.
const EXTENSION_LANGUAGE_OVERRIDES: Record<string, string> = {
  md: "markdown",
  markdown: "markdown",
  yaml: "yaml",
  yml: "yaml",
  rs: "rust",
  php: "php",
};

/** Both intake and the SQL analyzer recognize build-time SQL templates. */
export function isSqlSourcePath(path: string): boolean {
  return /\.sql(?:\.in)?$/iu.test(path);
}

/** Only bounded content from an ambiguous extension may override its default. */
export function ambiguousLanguageHint(path: string, head: Buffer): InventoryInputFile["language_hint"] {
  const text = head.toString("utf8");
  if (/\.php$/iu.test(path) && /^\s*<\?hh(?:\s|$)/iu.test(text)) return "hack";
  if (/\.rs$/iu.test(path)) {
    const preamble = /^(?:\s+|\/\/[^\r\n]*|\/\*(?:(?!\/\*|\*\/)[\s\S])*\*\/)+/u;
    const start = text.replace(preamble, "")
      .replace(/^#[ \t]*pragma[ \t]+version[ \t]*\(1\)[ \t]*/u, "")
      .replace(preamble, "");
    if (/^#[ \t]*pragma[ \t]+rs[ \t]+java_package_name[ \t]*\(/u.test(start)) return "renderscript";
  }
  return undefined;
}

function inferLanguage(path: string): string {
  if (isSqlSourcePath(path)) return "sql";
  const normalized = normalizeExtractorPath(path);
  const base = normalized.split("/").pop() ?? normalized;
  const extension = (
    base.includes(".") ? base.split(".").pop() ?? "" : ""
  ).toLowerCase();
  return (
    EXTENSION_LANGUAGE_OVERRIDES[extension] ??
    LANGUAGE_BY_EXTENSION[extension] ??
    "unknown"
  );
}

export function buildRepoManifest(
  repositoryName: string,
  files: InventoryInputFile[],
): RepoManifest {
  return {
    repository: {
      name: repositoryName,
    },
    generated_at: new Date().toISOString(),
    // Emit files in a deterministic path-sorted order. The intake walk pushes in
    // raw readdir (filesystem) order, which varies across OS and on unrelated
    // file adds/renames; preserving it churns repo_manifest's content_hash on
    // every re-extraction and cascades phantom staleness down the whole DAG
    // (repo_manifest → unit_manifest → risk_register → design_assessment →
    // design review), forcing redundant LLM re-review. Path is the unique key,
    // so sorting is semantically neutral and makes re-extraction byte-identical
    // when nothing changed.
    files: files
      .map((file) => ({
        path: file.path,
        language: file.language_hint ?? inferLanguage(file.path),
        size_bytes: file.size_bytes,
        hash: file.hash,
        ...(file.normalized_hash === undefined ? {} : { normalized_hash: file.normalized_hash }),
      }))
      .sort((a, b) => compareCodeUnits(a.path, b.path)),
  };
}
