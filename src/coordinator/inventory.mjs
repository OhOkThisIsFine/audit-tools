import ts from 'typescript';
import { isScriptFile } from '../snapshot.mjs';
import { grammarFor, scanGrammar } from './grammars.mjs';

function physicalLines(text) {
  if (!text) return 0;
  const parts = text.split(/\r\n|[\r\n\u2028\u2029]/);
  return parts.length - Number(parts.at(-1) === '');
}

function operation(node) {
  if (ts.isClassStaticBlockDeclaration(node) ||
      (ts.isFunctionLike(node) && 'body' in node && node.body)) return 'function';
  // Keep control transfers and individual operands, even if several share one line.
  if (ts.isExpression(node) || ts.isCaseOrDefaultClause(node) || ts.isCatchClause(node) ||
      (ts.isStatement(node) && !ts.isBlock(node) && !ts.isDeclarationStatement(node) &&
       !ts.isExpressionStatement(node))) return 'expression';
}

function describe(node, kind) {
  if (ts.isNumericLiteral(node)) return 'NumericLiteral';
  if (ts.isVariableStatement(node)) return 'VariableStatement';
  const syntax = ts.SyntaxKind[node.kind];
  if (ts.isBinaryExpression(node)) return syntax + ' ' + ts.tokenToString(node.operatorToken.kind);
  if (kind === 'function') {
    const name = node.name ?? node.parent.name;
    if (name && ts.isIdentifier(name)) return syntax + ' ' + name.text;
  }
  return syntax;
}

function scanScript({ path, text }, add, gaps) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const position = offset => source.getLineAndCharacterOfPosition(offset);
  // createSourceFile exposes parser diagnostics without resolving imports or reading a project.
  const { parseDiagnostics } = /** @type {ts.SourceFile & {parseDiagnostics: ts.DiagnosticWithLocation[]}} */ (source);
  for (const diagnostic of parseDiagnostics) {
    const { line, character } = position(diagnostic.start);
    gaps.push(`${path}:${line + 1}:${character + 1} TS${diagnostic.code} ` +
      ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '));
  }

  // Walk the recovered tree even on parse errors. Synthetic nodes cannot earn source credit.
  const pending = [source];
  while (pending.length) {
    const node = pending.pop();
    const kind = operation(node);
    if (kind) {
      const offset = node.getStart(source);
      if (offset < node.end) {
        const first = position(offset);
        const last = position(node.end - 1);
        const span = `${first.line + 1}:${first.character + 1}-${last.line + 1}:${last.character + 1}`;
        add(kind, first.line + 1, last.line + 1, describe(node, kind) + ' ' + span);
      }
    }
    const children = [];
    ts.forEachChild(node, child => { children.push(child); });
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
}

// IDs are local to one immutable snapshot. Sorting paths makes assignment order immaterial.
export async function inventory(files, { legacy = false } = {}) {
  const units = [];
  const gaps = [];
  const syntax = [];
  const byPath = new Map();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || !file.path || typeof file.text !== 'string') {
      throw new Error('Expected a source path and text');
    }
    if (byPath.has(file.path)) throw new Error('Duplicate source path: ' + file.path);
    byPath.set(file.path, file);
  }
  for (const path of [...byPath.keys()].sort()) {
    const file = byPath.get(path);
    const count = physicalLines(file.text);
    function add(kind, start, end, label) {
      units.push({ id: 'u' + units.length.toString(36), kind, path, start, end, label });
    }
    add('module', 1, count, 'Module');
    for (let i = 1; i <= count; i++) add('line', i, i, 'Line ' + i);
    const script = isScriptFile(path);
    const language = script ? 'typescript' : grammarFor(path, file.text);
    const diagnostics = [];
    try {
      if (script) scanScript(file, add, diagnostics);
      else if (legacy) diagnostics.push('No JS/TS syntax inventory for ' + path);
      else if (language) {
        for (const issue of await scanGrammar(language, file, add)) diagnostics.push(issue);
      }
    } catch (error) {
      diagnostics.push('Incomplete syntax inventory for ' + path + ': ' + error.message);
    }
    if (legacy) {
      // Keep the original inventory and journal IDs for existing v1 sessions.
      for (const issue of diagnostics) gaps.push(issue);
      continue;
    }
    // No file type is implicitly inert. Any unparsed structure must be
    // identified independently from the original text before closing it.
    // SQL statement boundaries do not describe quoted procedural bodies.
    const manual = count > 0 && (!language || language === 'postgresql' || diagnostics.length > 0);
    if (manual) add('structure', 1, count, 'Reconcile independent source inventories');
    syntax.push({ path, grammar: language ?? null, manual, diagnostics });
  }
  return { units, gaps, syntax };
}
