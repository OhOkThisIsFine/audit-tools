// sites-pinned: none - Test-suite reduction removed the bound test.
import { parse as parseYaml } from "yaml";

/**
 * Vetted-parser YAML helpers for the manifest-edge extractors. Replaces the
 * prior line scanner, which understood only `key: value` / `- item` lines and a
 * single-line flow list, silently missing block sequences nested under maps,
 * flow collections, multi-line scalars, and anchors — dropping the path edges
 * those YAML configs declare (A5+A11). `yaml` (eemeli) is a pure-JS,
 * spec-compliant parser. All helpers degrade to empty on malformed input: the
 * graph builder treats an unparseable manifest as declaring no edges, never
 * throwing.
 */

/** Parse YAML, degrading to `undefined` on malformed input (never throws). */
export function parseYamlSafe(content: string): unknown {
  try {
    return parseYaml(content);
  } catch {
    return undefined;
  }
}

/** The top-level object value of a parsed YAML document, or undefined. */
export function yamlRootObject(content: string): Record<string, unknown> | undefined {
  const root = parseYamlSafe(content);
  return root && typeof root === "object" && !Array.isArray(root)
    ? (root as Record<string, unknown>)
    : undefined;
}

/**
 * Every string SCALAR VALUE reachable in a parsed YAML value, walked depth-first
 * through maps and sequences (map keys are not collected — only values, matching
 * the prior extractor that read the value side of `key: value` and list items).
 * Nested structures the line scanner could not reach are now included.
 */
export function collectYamlStringScalars(value: unknown, out: string[] = []): string[] {
  const visited = new WeakSet<object>();
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      out.push(current);
    } else if (current !== null && typeof current === "object" && !visited.has(current)) {
      visited.add(current);
      const values: readonly unknown[] = Array.isArray(current) ? current : Object.values(current);
      // Reverse-push so the LIFO stack preserves depth-first encounter order.
      for (let i = values.length - 1; i >= 0; i--) pending.push(values[i]);
    }
  }
  return out;
}
