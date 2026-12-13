import ts from 'typescript';
import { discoverCommands } from './commands.mjs';
import { isScriptFile } from './snapshot.mjs';

// Both demonstration methods check the same public rule. Only discovery differs.
function categories(fn) {
  if (fn.parameters.length !== 1) return;
  const { name, type } = fn.parameters[0];
  if (!ts.isIdentifier(name) || !type || !ts.isTypeLiteralNode(type)) return;
  const fields = new Set();
  for (const member of type.members) {
    if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name) || member.questionToken ||
      member.type?.kind !== ts.SyntaxKind.NumberKeyword) return;
    fields.add(member.name.text);
  }
  if (fields.size) return { parameter: name.text, fields };
}

// Only direct sums establish which fields were included. A call could contribute
// any field, so discard the partial result if even one term is unsupported.
function collectTerms(expr, parameter, fields) {
  if (ts.isParenthesizedExpression(expr)) return collectTerms(expr.expression, parameter, fields);
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return collectTerms(expr.left, parameter, fields) && collectTerms(expr.right, parameter, fields);
  }
  return ts.isPropertyAccessExpression(expr) && !expr.questionDotToken &&
    ts.isIdentifier(expr.expression) && expr.expression.text === parameter && fields.delete(expr.name.text);
}

function handlerScopes(files, unresolved) {
  const { commands, gaps } = discoverCommands(files);
  for (const { path, line, reason } of gaps) unresolved.push(`${path}:${line} ${reason}`);
  if (!commands.length && !gaps.length) unresolved.push('No command registry found.');
  const scopes = new Map();
  for (const { handler } of commands) {
    if (!handler) continue;
    if (!scopes.has(handler.path)) scopes.set(handler.path, new Set());
    scopes.get(handler.path).add(`${handler.start}-${handler.end}`);
  }
  return scopes;
}

/** Offline example participants for the numeric category totals experiment. */
export function audit(method, { files }) {
  if (method !== 'file-first' && method !== 'operation-first') throw new Error('Unknown built-in method: ' + method);
  const sources = new Map();
  for (const { path, text } of files) {
    if (isScriptFile(path)) sources.set(path, text);
  }
  const findings = [];
  const unresolved = [];
  const scopes = method === 'operation-first' ? handlerScopes(sources, unresolved) : undefined;
  let inspected = 0;
  for (const [path, text] of sources) {
    if (scopes && !scopes.has(path)) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const lineAt = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
    for (const fn of source.statements) {
      if (!ts.isFunctionDeclaration(fn) || !fn.body) continue;
      if (scopes && !scopes.get(path).has(`${lineAt(fn.getStart())}-${lineAt(fn.end - 1)}`)) continue;
      const input = categories(fn);
      if (!input) continue;
      inspected++;
      const [statement] = fn.body.statements;
      if (fn.body.statements.length !== 1 || !ts.isReturnStatement(statement) || !statement.expression ||
        !collectTerms(statement.expression, input.parameter, input.fields)) {
        unresolved.push(`${path}:${lineAt(fn.getStart())} Expected a direct sum of input fields.`);
        continue;
      }
      for (const field of input.fields) {
        findings.push({ claim: `Total omits ${field}.`, evidence: [{ path, line: lineAt(statement.getStart()) }] });
      }
    }
  }
  if (!inspected && !unresolved.length) unresolved.push('No supported total function found.');
  return { findings, unresolved };
}
