// sites-pinned: none - Test-suite reduction removed the bound test.
// The commit gate consumes this optional diagnostic; the contract-test runner
// need not emit it. Absence never allows the caller to guess a failure cause.
const ATTRIBUTION_PREFIX = "[vitest-gate] ATTRIBUTION:";

/**
 * Read the last reported failure-attribution line from a block of
 * output. Returns null when the runner stated nothing — which a caller must
 * treat as unattributable rather than as permission to assert a cause.
 *
 * @param {string} text
 * @returns {{attributable: true, failedFiles: string[]} | {attributable: false, reason: string} | null}
 */
export function parseAttributionLine(text) {
  const line = (text ?? "")
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.includes(ATTRIBUTION_PREFIX));
  if (!line) return null;
  const body = line.slice(line.indexOf(ATTRIBUTION_PREFIX) + ATTRIBUTION_PREFIX.length).trim();
  if (body.startsWith("files=")) {
    const failedFiles = body.slice("files=".length).split(",").map((f) => f.trim()).filter(Boolean);
    if (failedFiles.length > 0) return { attributable: true, failedFiles };
    return { attributable: false, reason: "the runner reported an empty file list" };
  }
  const reason = body.replace(/^unattributable\s*[—-]\s*/, "");
  return { attributable: false, reason: reason || "the runner did not say why" };
}
