// sites-pinned: none - Test-suite reduction removed the bound test.
import { resolveWithinRoot, type GraphEdge } from "audit-tools/shared";
import { isSqlSourcePath } from "../fileInventory.js";
import { graphEdge, normalizeGraphPath } from "../graphPathUtils.js";
import { DEFAULT_MAX_BYTES, defaultReadFileText } from "../readFileText.js";
import type { AnalyzerContext, AnalyzerOutput, LanguageAnalyzer } from "./types.js";

type Token = { word: string; quoted?: true };
type SymbolUse = { kind: "function" | "table"; key: string; name: string };
type SqlFacts = { definitions: SymbolUse[]; references: SymbolUse[] };

/** Ignore comments and strings entirely for matching, but keep literals as
 * barriers. Quoted identifiers are case-sensitive; unquoted names fold as in
 * PostgreSQL. Dollar-quoted bodies are opaque, including dynamic SQL. */
function tokens(source: string): Token[] {
  const pattern = /\s+|--[^\r\n]*|\/\*|(?:[eE])?'|"(?:[^"]|"")*"|\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\$|[a-zA-Z_][a-zA-Z_0-9$]*|./sy;
  const output: Token[] = [];
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const word = match[0];
    if (/^\s/u.test(word) || word.startsWith("--")) continue;
    if (word === "/*") {
      let depth = 1;
      while (depth && pattern.lastIndex < source.length) {
        const i = pattern.lastIndex;
        if (source.startsWith("/*", i)) { depth++; pattern.lastIndex += 2; }
        else if (source.startsWith("*/", i)) { depth--; pattern.lastIndex += 2; }
        else pattern.lastIndex++;
      }
      continue;
    }
    if (word.endsWith("'")) {
      const escaped = word.length > 1;
      while (pattern.lastIndex < source.length) {
        const i = pattern.lastIndex++;
        if (escaped && source[i] === "\\") pattern.lastIndex++;
        else if (source[i] === "'") {
          if (source[pattern.lastIndex] === "'") pattern.lastIndex++;
          else break;
        }
      }
      output.push({ word: "'" });
    } else if (word.length >= 2 && word.startsWith("$") && word.endsWith("$")) {
      const end = source.indexOf(word, pattern.lastIndex);
      pattern.lastIndex = end < 0 ? source.length : end + word.length;
      output.push({ word: "'" });
    } else if (word.startsWith('"') && word.length >= 2) {
      output.push({ word: word.slice(1, -1).replaceAll('""', '"'), quoted: true });
    } else {
      output.push({ word: word.toLowerCase() });
    }
  }
  return output;
}

function sqlFacts(text: string): SqlFacts {
  const items = tokens(text);
  const definitions: SymbolUse[] = [];
  const references: SymbolUse[] = [];
  const is = (i: number, word: string) => !items[i]?.quoted && items[i]?.word === word;
  const identifier = (i: number) => items[i] && (items[i].quoted || /^[a-z_]/u.test(items[i].word));
  function name(i: number, kind: SymbolUse["kind"], definition = false): SymbolUse | undefined {
    if (!identifier(i)) return;
    const parts = [items[i].word];
    if (is(++i, ".")) {
      if (!identifier(++i)) return;
      parts.push(items[i++].word);
    }
    if (!is(i, "(") && (definition || kind === "function" || is(i, "."))) return;
    if (definition && kind === "function") {
      let depth = 1;
      while (depth && ++i < items.length && !is(i, ";")) {
        if (is(i, "(")) depth++;
        else if (is(i, ")")) depth--;
      }
      if (depth || !is(i + 1, "returns")) return;
    }
    return { kind, key: JSON.stringify([kind, ...parts]), name: parts.map(part => JSON.stringify(part)).join(".") };
  }
  for (let i = 0; i < items.length; i++) {
    if (is(i, "create")) {
      let j = i + (is(i + 1, "or") && is(i + 2, "replace") ? 3 : 1);
      const kind = is(j, "function") ? "function" : is(j, "table") ? "table" : undefined;
      if (!kind) continue;
      j++;
      if (kind === "table" && is(j, "if") && is(j + 1, "not") && is(j + 2, "exists")) j += 3;
      const definition = name(j, kind, true);
      if (definition) definitions.push(definition);
    } else if (is(i, "select") || is(i, "perform") || is(i, "references")) {
      // Single head expression only; don't claim to parse arbitrary SQL.
      const reference = name(i + 1, is(i, "references") ? "table" : "function");
      if (reference) references.push(reference);
    }
  }
  return { definitions, references };
}

/** Version-to-version extension scripts and migration folders aren't proof of
 * what a current caller resolves to. We neither execute migration order nor
 * infer a search_path: only an exact name with one non-migration file wins. */
function isMigration(file: string): boolean {
  const path = normalizeGraphPath(file).toLowerCase();
  return /(?:^|\/)(?:migrations?|upgrades?)(?:\/|$)/u.test(path) ||
    /(?:^|\/)[^/]+--[^/]+--[^/]+\.sql(?:\.in)?$/u.test(path);
}

async function analyze(files: string[], context: AnalyzerContext): Promise<AnalyzerOutput> {
  const definitions = new Map<string, Set<string>>();
  const usesByFile = new Map<string, SymbolUse[]>();
  // Sequential bounded reads avoid retaining source text or opening the whole
  // repository at once. Graph input is already admitted by the orchestrator.
  for (const file of files) {
    const absolute = resolveWithinRoot(context.root, file, { allowRoot: false });
    const text = absolute && await defaultReadFileText(absolute, DEFAULT_MAX_BYTES);
    if (!text) continue;
    const facts = sqlFacts(text);
    if (isMigration(file)) continue;
    usesByFile.set(file, facts.references);
    for (const definition of facts.definitions) {
      const paths = definitions.get(definition.key) ?? new Set<string>();
      paths.add(file);
      definitions.set(definition.key, paths);
    }
  }
  const edges: GraphEdge[] = [];
  for (const [file, uses] of usesByFile) {
    const seen = new Set<string>();
    for (const use of uses) {
      const candidates = definitions.get(use.key);
      if (candidates?.size !== 1) continue;
      const [target] = candidates;
      if (target === file || seen.has(use.key)) continue;
      seen.add(use.key);
      edges.push(graphEdge({
        from: file, to: target, kind: use.kind === "function" ? "sql-function-reference" : "sql-foreign-key-reference",
        confidence: 0.75,
        reason: `SQL references ${use.name}; the only matching non-migration CREATE ${use.kind.toUpperCase()} found in scope is in this file.`,
      }));
    }
  }
  return { edges };
}

export const sqlAnalyzer: LanguageAnalyzer = { id: "sql", supports: isSqlSourcePath, analyze };
