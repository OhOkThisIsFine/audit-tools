import { posix } from 'node:path';
import ts from 'typescript';

const registryName = /^(?:verbs|commands|routes|command_?(?:table|routes))$/i;

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))) {
    node = node.expression;
  }
  return node;
}

function span(node) {
  const source = node.getSourceFile();
  const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
  return { path: source.fileName, start: line(node.getStart()), end: line(node.end - 1) };
}

// JSON parsing can round distinct integers to the same Number.
export function isComparableValue(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
}

// Check the whole module, including later declarations and non-relative imports.
// An unrelated use can obscure a conversion. Cache the scan without retaining trees.
const stringConflicts = new WeakMap();
function mayRedefineString(source) {
  function visit(node) {
    if (ts.isIdentifier(node) && node.text === 'String') {
      return ts.isCallExpression(node.parent) && node.parent.expression === node ? undefined : true;
    }
    // A quoted key can also replace the global, e.g. Reflect.set(globalThis, 'String', f).
    if (ts.isStringLiteralLike(node) && node.text === 'String') return true;
    return ts.forEachChild(node, visit);
  }
  if (!stringConflicts.has(source)) stringConflicts.set(source, Boolean(visit(source)));
  return stringConflicts.get(source);
}

// Keep the relationship to an argument, never an input or expected result.
function parameterReturn(fn, node) {
  const stringify = ts.isCallExpression(node) && !node.questionDotToken &&
    ts.isIdentifier(node.expression) && node.expression.text === 'String' && node.arguments.length === 1;
  const input = stringify ? unwrap(node.arguments[0]) : node;
  if (!ts.isIdentifier(input)) return;
  const names = fn.parameters.map(p => p.name.text);
  const argumentIndex = names.indexOf(input.text);
  if (argumentIndex < 0 || names.lastIndexOf(input.text) !== argumentIndex ||
    names.includes('this') || fn.parameters[argumentIndex].dotDotDotToken) return;
  const source = span(node);
  if (stringify && mayRedefineString(fn.getSourceFile())) {
    return { source, reason: 'String may be shadowed or reassigned in this module' };
  }
  return { source, argumentIndex, ...(stringify ? { conversion: 'String' } : {}) };
}

// Only read syntax. Even a single return inside a branch or nested function
// doesn't establish what the registered handler returns.
function directReturn(fn) {
  if (fn.asteriskToken || fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) {
    return { reason: 'Async or generator handler' };
  }
  if (fn.parameters.some(p => p.initializer || !ts.isIdentifier(p.name))) {
    return { reason: 'Default or destructured parameter' };
  }
  let expression = fn.body;
  if (ts.isBlock(expression)) {
    const { statements } = expression;
    if (statements.length !== 1 || !ts.isReturnStatement(statements[0]) || !statements[0].expression) {
      return { reason: 'Expected a single return statement with a value' };
    }
    expression = statements[0].expression;
  }
  const node = unwrap(expression);
  let value;
  if (ts.isStringLiteralLike(node)) value = node.text;
  else if (node.kind === ts.SyntaxKind.TrueKeyword) value = true;
  else if (node.kind === ts.SyntaxKind.FalseKeyword) value = false;
  else if (node.kind === ts.SyntaxKind.NullKeyword) value = null;
  else if (ts.isNumericLiteral(node)) value = Number(node.text);
  else if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const operand = unwrap(node.operand);
    if (ts.isNumericLiteral(operand)) value = -Number(operand.text);
  }
  if (isComparableValue(value)) return { value, source: span(node) };
  return parameterReturn(fn, node) ?? { source: span(node), reason: 'Unsupported return expression' };
}

function describeHandler(declaration, fn = declaration) {
  return { handler: span(declaration), returnEvidence: directReturn(fn) };
}

// A write makes the initializer unreliable. Prefer a gap to choosing which
// branch ran. This conservative check can also flag a shadowed name.
function invalidateWrites(source, locals) {
  function invalidate(node) {
    const target = unwrap(node);
    if (ts.isIdentifier(target) && locals.has(target.text)) locals.set(target.text, null);
    else if (ts.isArrayLiteralExpression(target)) target.elements.forEach(invalidate);
    else if (ts.isObjectLiteralExpression(target)) target.properties.forEach(invalidate);
    else if (ts.isPropertyAssignment(target)) invalidate(target.initializer);
    else if (ts.isShorthandPropertyAssignment(target)) invalidate(target.name);
    else if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target) ||
      ts.isNonNullExpression(target)) invalidate(target.expression);
  }
  function visit(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      invalidate(node.left);
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      invalidate(node.initializer);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      invalidate(node.operand);
    }
    ts.forEachChild(node, visit);
  }
  if (locals.size) visit(source);
}

/**
 * Discover direct, top-level tables and named relative imports. Runtime builders,
 * computed keys and re-export chains cannot be resolved from these declarations.
 * @param {Map<string, string>} files Source text keyed by repository-relative path.
 * @param {string} [entry] Limit tables to this dispatcher, keeping all handler sources.
 */
export function discoverCommands(files, entry) {
  const commands = [];
  const gaps = [];
  const modules = new Map();
  const host = { fileExists: path => files.has(path), readFile: path => files.get(path) };
  const inScope = path => entry === undefined || path === entry;

  function gap(node, reason) {
    const { path, start: line } = span(node);
    gaps.push({ path, line, reason });
  }

  function readModule(path) {
    if (modules.has(path)) return modules.get(path);
    const source = ts.createSourceFile(path, files.get(path), ts.ScriptTarget.Latest, true);
    const info = { tables: [], locals: new Map(), imports: new Map(), exports: new Map(), targets: new Map() };
    modules.set(path, info);
    if (source.isDeclarationFile) return info;
    // TypeScript 5.9 populates this field but omits it from the public SourceFile
    // type. If the compiler changes, never count a recovered tree as valid.
    const diagnostics = /** @type {ts.SourceFile & {parseDiagnostics?: readonly ts.DiagnosticWithLocation[]}} */
      (source).parseDiagnostics;
    if (!diagnostics) {
      gaps.push({ path, line: 1, reason: 'TypeScript parser diagnostics unavailable' });
      return info;
    }
    if (diagnostics.length) {
      for (const error of diagnostics) {
        const line = source.getLineAndCharacterOfPosition(error.start).line + 1;
        gaps.push({ path, line, reason: ts.flattenDiagnosticMessageText(error.messageText, '\n') });
      }
      return info;
    }

    for (const statement of source.statements) {
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      if (modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
      const exported = modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
        && !modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
      function define(name, handler) {
        info.locals.set(name, info.locals.has(name) ? null : handler);
        if (exported) info.exports.set(name, name);
      }
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        define(statement.name.text, describeHandler(statement));
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name)) continue;
          const name = declaration.name.text;
          const value = unwrap(declaration.initializer);
          if (inScope(path) && registryName.test(name)) info.tables.push(declaration);
          if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
            define(name, describeHandler(declaration, value));
          }
        }
      } else if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly &&
        ts.isStringLiteral(statement.moduleSpecifier)) {
        const bindings = statement.importClause?.namedBindings;
        const specifier = statement.moduleSpecifier.text;
        if (!bindings || !ts.isNamedImports(bindings) || !/^\.\.?\//.test(specifier)) continue;
        for (const item of bindings.elements) {
          if (!item.isTypeOnly) info.imports.set(item.name.text, {
            specifier, name: (item.propertyName ?? item.name).text,
          });
        }
      } else if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier &&
        !statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const item of statement.exportClause.elements) {
          if (!item.isTypeOnly) info.exports.set(item.name.text, (item.propertyName ?? item.name).text);
        }
      }
    }
    invalidateWrites(source, info.locals);
    return info;
  }

  function importedPath(path, specifier) {
    // TypeScript substitutes .ts and .d.ts for .js. A committed JS entry
    // importing a real JS file must cite that file, even beside TS sources.
    const exact = posix.join(posix.dirname(path), specifier);
    if (/\.[cm]?jsx?$/i.test(path) && files.has(exact)) return exact;
    const options = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Node10 };
    return ts.resolveModuleName(specifier, path, options, host).resolvedModule?.resolvedFileName;
  }

  function resolve(info, path, value) {
    if (!value) return null;
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isMethodDeclaration(value)) {
      return describeHandler(value);
    }
    if (!ts.isIdentifier(value)) return null;
    const binding = info.imports.get(value.text);
    if (!binding) return info.locals.get(value.text);
    const { specifier } = binding;
    if (!info.targets.has(specifier)) info.targets.set(specifier, importedPath(path, specifier));
    const target = info.targets.get(specifier);
    if (!target || !files.has(target)) return null;
    const imported = readModule(target);
    return imported.locals.get(imported.exports.get(binding.name));
  }

  for (const [path, text] of files) {
    if (!inScope(path)) continue;
    if (!/command|verbs|routes/i.test(text)) continue;
    const info = readModule(path);
    const registrations = [];
    const counts = new Map();
    for (const table of info.tables) {
      const value = unwrap(table.initializer);
      if (!value || !(ts.isArrayLiteralExpression(value) || ts.isObjectLiteralExpression(value))) {
        gap(table, 'Expected a literal command array or object');
        continue;
      }
      for (const row of ts.isArrayLiteralExpression(value) ? value.elements : value.properties) {
        let name, handler;
        const item = unwrap(row);
        if (ts.isArrayLiteralExpression(item)) {
          const key = unwrap(item.elements[0]);
          if (key && ts.isStringLiteralLike(key)) name = key.text;
          handler = item.elements[1];
        } else if (ts.isPropertyAssignment(row) || ts.isShorthandPropertyAssignment(row) ||
          ts.isMethodDeclaration(row)) {
          if (ts.isComputedPropertyName(row.name)) {
            gap(row, 'Computed command key');
            continue;
          }
          if (ts.isStringLiteralLike(row.name) || ts.isIdentifier(row.name)) name = row.name.text;
          if (ts.isPropertyAssignment(row)) handler = row.initializer;
          if (ts.isShorthandPropertyAssignment(row)) handler = row.name;
          if (ts.isMethodDeclaration(row) && row.body) handler = row;
        }
        if (!name) {
          gap(row, 'Unsupported command row or dynamic name');
          continue;
        }
        const target = resolve(info, path, unwrap(handler));
        registrations.push({ name, declaration: span(row), target });
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    // Future imports need only the exported facts, never this syntax tree.
    info.tables.length = 0;
    for (const { name, declaration, target } of registrations) {
      const line = declaration.start;
      if (counts.get(name) > 1) {
        gaps.push({ path, line, reason: `Duplicate command "${name}"` });
      } else if (!target) {
        gaps.push({ path, line, reason: `Unresolved handler for "${name}"` });
      } else {
        commands.push({ name, declaration, ...target });
        continue;
      }
      commands.push({ name, declaration, handler: null });
    }
  }
  return { commands, gaps };
}
