// sites-pinned: tests/shared/backlog-status-tokens.test.ts, tests/shared/backlog-line-numbers.test.ts
/**
 * Sequential line filter for fenced examples. Backlog guards allow deeper
 * indentation by default. A closer must use the opener's marker, be at least
 * as wide, and cannot carry an info string.
 */
export function markdownFenceFilter({ allowIndented = true } = {}) {
  let opener = null;
  return (line) => {
    const match = allowIndented || /^[ \t]{0,3}\S/.test(line)
      ? /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
      : null;
    if (opener !== null) {
      if (match && match[1][0] === opener[0] && match[1].length >= opener.length && !match[2].trim()) {
        opener = null;
      }
      return true;
    }
    if (!match || (match[1][0] === "`" && match[2].includes("`"))) return false;
    opener = match[1];
    return true;
  };
}
