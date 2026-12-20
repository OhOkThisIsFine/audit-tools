import ts from 'typescript';
import { isScriptFile } from '../snapshot.mjs';

// Scan only delivered focus text. A named import (including the original
// name of an alias) can be useful even when the caller passes a callback
// without invoking it. Script comments and module strings are not names.
function collect(names, path, text) {
  if (!isScriptFile(path)) {
    for (const [word] of text.matchAll(/[\p{ID_Continue}$\u200c\u200d]+/gu)) {
      if (/^[\p{ID_Start}_$]/u.test(word)) names.add(word);
    }
    return;
  }
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    if (scanner.isIdentifier()) names.add(scanner.getTokenValue());
  }
}

// Candidate coordinates only. Keep ambiguous definitions distinct and
// leave every original connection intact, including those without a hit.
export function connectionAnchors(packet, dependencies) {
  const { phase, connections, focus, files, excerpts } = packet;
  if ((phase !== 'read' && phase !== 'check') || !connections?.length) return [];
  const names = new Set();
  for (const file of [...files, ...excerpts]) {
    if (file.path === focus) collect(names, focus, file.text);
  }
  if (!names.size) return [];
  const rows = [];
  for (const [index, [, path]] of connections.entries()) {
    const matches = [];
    for (const [name, , start, end] of dependencies.bodies.get(path) ?? []) {
      if (names.has(name)) matches.push([name, start, end]);
    }
    if (matches.length) rows.push([index, matches]);
  }
  return rows;
}
