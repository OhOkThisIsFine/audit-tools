// sites-pinned: none - Test-suite reduction removed the bound test.
import type { GraphEdge } from "audit-tools/shared";
import { graphEdge } from "./graphPathUtils.js";

const identifier = "[A-Za-z_][A-Za-z_0-9]*";
const qualifiedName = identifier + "(?:\\\\" + identifier + ")*";
const namespacePattern = new RegExp("^namespace(?: +(" + qualifiedName + "))? *([;{])$", "i");
const importPattern = new RegExp("^\\\\?(" + qualifiedName + ")(?: +as +(" + identifier + "))?$", "i");
const declarationPattern = new RegExp("^(?:(?:abstract|final|readonly) +)*(?:class|interface|trait|enum) +(" + identifier + ")$", "i");

// Keep executable punctuation, but do not let strings/comments create fake
// declarations. Heredoc and mixed HTML are intentionally not inferred here.
const lexical = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|#(?!\[)[^\r\n]*|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|<<<|\?>/g;

function phpClassFacts(source: string) {
  const opening = /^\uFEFF?\s*<\?php\b/i.exec(source);
  if (!opening) return;
  let unsupported = false;
  const code = source.slice(opening[0].length).replace(lexical, (token, offset: number, body: string) => {
    if (token === "<<<" || (token === "?>" && body.slice(offset + 2).trim()) ||
      ((token.startsWith("//") || token.startsWith("#")) && token.includes("?>"))) unsupported = true;
    if (/^['"`]/.test(token)) return " @string@ ";
    return " ";
  });
  if (unsupported) return;
  const declarations = new Set<string>();
  const imports = new Set<string>();
  const aliases = new Map<string, string | undefined>();
  let namespace = "";
  let scopeDepth = 0;
  let depth = 0;
  let start = 0;
  for (const match of code.matchAll(/[;{}]/g)) {
    const end = match.index;
    const mark = match[0];
    if (depth === scopeDepth) {
      const statement = code.slice(start, end).trim().replace(/\s+/g, " ");
      const ns = namespacePattern.exec(statement + mark);
      if (ns && depth === 0) {
        namespace = ns[1] ?? "";
        aliases.clear();
        scopeDepth = mark === "{" ? 1 : 0;
      } else if (mark === ";" && /^use /i.test(statement)) {
        const use = statement.slice(4).split(",").map(item => importPattern.exec(item.trim()));
        if (use.every(item => item !== null)) {
          for (const item of use) {
            const name = item[1]!.toLowerCase();
            const alias = (item[2] ?? name.split("\\").at(-1)!).toLowerCase();
            const prior = aliases.get(alias);
            if (aliases.has(alias) && prior !== name) aliases.set(alias, undefined);
            else aliases.set(alias, name);
          }
        }
      } else if (mark === "{") {
        const header = statement.split(/\b(?:extends|implements) /i, 1)[0]!.trim();
        const declaration = declarationPattern.exec(header);
        if (declaration) {
          declarations.add((namespace ? namespace + "\\" + declaration[1] : declaration[1]!).toLowerCase());
        }
      }
      if (mark === "}" && scopeDepth === 1) {
        for (const name of aliases.values()) if (name) imports.add(name);
        aliases.clear();
        namespace = "";
        scopeDepth = 0;
      }
    }
    depth += mark === "{" ? 1 : mark === "}" ? -1 : 0;
    if (depth < 0) return;
    start = end + 1;
  }
  if (depth !== 0) return;
  for (const name of aliases.values()) if (name) imports.add(name);
  return { declarations, imports };
}

/** Only link explicit class imports to a uniquely observed class-like declaration.
 * Do not infer aliases from filenames, dependency packages or loader configuration. */
export function extractPhpClassImportEdges(
  fileContents: Readonly<Record<string, string>>,
  admittedPaths: ReadonlySet<string>,
): GraphEdge[] {
  const declarations = new Map<string, string | undefined>();
  const importsByPath = new Map<string, Set<string>>();
  for (const [path, content] of Object.entries(fileContents)) {
    if (!/\.php$/i.test(path) || !admittedPaths.has(path)) continue;
    const facts = phpClassFacts(content);
    if (!facts) continue;
    for (const name of facts.declarations) {
      declarations.set(name, declarations.has(name) ? undefined : path);
    }
    if (facts.imports.size) importsByPath.set(path, facts.imports);
  }
  const edges: GraphEdge[] = [];
  for (const [from, imports] of importsByPath) {
    for (const name of imports) {
      const target = declarations.get(name);
      if (target && target !== from) {
        edges.push(graphEdge({ from, to: target, kind: "php-class-import", confidence: 0.95, reason: "Explicit PHP use with a unique in-scope class-like declaration" }));
      }
    }
  }
  return edges;
}
