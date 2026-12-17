import { posix } from 'node:path';

// These are possible uses, not a module loader. Only resolve names against the
// frozen paths. A colliding alias stays ambiguous regardless of iteration order.
function indexPaths(files) {
  const exact = new Set(files.map(f => f.path));
  const aliases = new Map(), suffixes = new Map();
  function register(map, key, path) {
    if (map.has(key) && map.get(key) !== path) map.set(key, null);
    else map.set(key, path);
  }
  for (const path of exact) {
    const { dir, name, ext } = posix.parse(path);
    const names = new Set([path, posix.join(dir, name)]);
    if (dir && ['index', '__init__', 'mod'].includes(name)) names.add(dir);
    // Some source trees name a compiled sibling in the import.
    if (/^\.[cm]?tsx?$/.test(ext)) names.add(posix.join(dir, name + ext.replace('t', 'j')));
    for (const alias of names) {
      register(aliases, alias, path);
      for (let i = alias.indexOf('/'); i !== -1; i = alias.indexOf('/', i + 1)) {
        register(suffixes, alias.slice(i + 1), path);
      }
    }
  }

  function lookup(key) {
    if (key.endsWith('/')) key = key.slice(0, -1);
    return exact.has(key) ? key : aliases.get(key);
  }

  return (from, specifier, module) => {
    let path = specifier.replace(/\\+/g, '/');
    if (module) {
      // Package names, including leading dots relative to the current package.
      const dots = path.match(/^\.+/)?.[0].length ?? 0;
      const prefix = dots ? './' + '../'.repeat(dots - 1) : '';
      path = prefix + path.slice(dots).replace(/::|\./g, '/');
    }
    if (path.startsWith('/')) return lookup(posix.normalize(path).slice(1));
    const local = lookup(posix.join(posix.dirname(from), path));
    if (/^\.\.?\//.test(path)) return local;
    const root = lookup(posix.normalize(path));
    if (root !== undefined && local !== undefined && root !== local) return null;
    if (root !== undefined || local !== undefined) return root === undefined ? local : root;
    // A unique suffix handles repositories with a source root or package prefix.
    return module || path.includes('/') ? suffixes.get(path) : undefined;
  };
}

const quoted = /(["'`])([^"'`]+)\1/g;
const declaration = /^(?:#\s*|@|pub\s+)?(?:import(?:\s+static)?|include|require|source|from|use|using|mod|open)\s+<?([\p{L}\p{N}_$./:-]+)(.*)$/u;
const setting = /^(?:[\w.-]+\s*[:=]\s*|-\s+)?([\p{L}\p{N}_$./\\-]+)[,;]?(?:\s+(?:#|\/\/).*)?$/u;
const qualified = /(?<![\p{L}\p{N}_$.])([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}\p{N}_$]+)+)\.[\p{L}\p{N}_$]+\s*\(/gu;

function* references(source) {
  const line = source.trim();
  if (/^(?:\/\/|\/\*|--|#(?!\s*include\b))/.test(line)) return;
  let end = 0;
  for (const match of line.matchAll(quoted)) {
    const prefix = line.slice(end, match.index);
    end = match.index + match[0].length;
    const imported = /(?:\b(?:from|import|require|include|source|require_relative)|^use)\s*(?:\(\s*)?$/.test(prefix);
    const literal = /(?:^|[=(:,[>{-])\s*$/.test(prefix) && /[./\\]/.test(match[2]);
    if (imported || literal) yield [match[2], false];
  }

  const code = line.replace(quoted, ' ');
  const route = setting.exec(code)?.[1];
  if (route && /[./\\]/.test(route)) yield [route, false];

  // Qualified calls can cross a boundary even without an import declaration.
  // Ignore bare receiver names such as object.method() to avoid guessing types.
  for (const match of code.matchAll(qualified)) yield [match[1], true];

  const match = declaration.exec(code);
  if (!match || /^import\b.*\bfrom\b/.test(code)) return;
  const [, target, rest] = match;
  if (!/^\s*(?:$|[;,*>{#]|\/\/|(?:as|import)\b)/.test(rest)) return;
  if (target.includes('/') || /^(?:#\s*)?(?:include|source)\b/.test(code)) {
    yield [target, false];
    return;
  }
  const name = target.replace(/^crate::/, '').replace(/^self::/, '.').replace(/^super::/, '..');
  yield [name, true];
  const members = rest.match(/^\s+import\s+\(?([^#;]+)/)?.[1];
  for (const item of members?.split(',') ?? []) {
    const member = item.trim().match(/^[\p{L}\p{N}_]+/u)?.[0];
    if (member) yield [name + (name.endsWith('.') ? '' : '.') + member, true];
  }
  if (name.includes('::')) yield [name.slice(0, name.lastIndexOf('::')), true];
}

// Keep one witness per directed pair. Readers must still check further uses,
// implicit calls, generated references and unresolved runtime routing.
/** @param {{path: string, text: string}[]} files */
export function boundaries(files) {
  const resolve = indexPaths(files);
  const result = [];
  for (const { path: from, text } of files) {
    const seen = new Set();
    for (const [i, line] of text.split(/\r\n|[\r\n\u2028\u2029]/).entries()) {
      for (const [specifier, module] of references(line)) {
        const to = resolve(from, specifier, module);
        if (!to || to === from || seen.has(to)) continue;
        seen.add(to);
        result.push({ from, to, line: i + 1 });
      }
    }
  }
  return result.sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 :
    a.line - b.line || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
}
