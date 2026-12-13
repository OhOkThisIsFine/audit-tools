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

function span(node, last = node) {
  const source = node.getSourceFile();
  const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
  return { path: source.fileName, start: line(node.getStart()), end: line(last.end - 1) };
}

// JSON parsing can round distinct integers to the same Number.
export function isComparableValue(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
}

// A quoted key can also replace the global, e.g. Reflect.set(globalThis, 'String', f).
function mayRedefineString(node) {
  if (node.text !== 'String') return false;
  return ts.isStringLiteralLike(node) || (ts.isIdentifier(node) &&
    !(ts.isCallExpression(node.parent) && node.parent.expression === node));
}

// Keep the relationship to an argument, never an input or expected result.
function parameterReturn(fn, node, stringConflict) {
  const stringify = ts.isCallExpression(node) && !node.questionDotToken &&
    ts.isIdentifier(node.expression) && node.expression.text === 'String' && node.arguments.length === 1;
  const input = stringify ? unwrap(node.arguments[0]) : node;
  if (!ts.isIdentifier(input)) return;
  const names = fn.parameters.map(p => p.name.text);
  const argumentIndex = names.indexOf(input.text);
  if (argumentIndex < 0 || names.lastIndexOf(input.text) !== argumentIndex ||
    names.includes('this') || fn.parameters[argumentIndex].dotDotDotToken) return;
  const source = span(node);
  if (stringify && stringConflict) {
    return { source, reason: 'String may be shadowed or reassigned in this module' };
  }
  return { source, argumentIndex, ...(stringify ? { conversion: 'String' } : {}) };
}

// Only read syntax. Even a single return inside a branch or nested function
// doesn't establish what the registered handler returns.
function directReturn(fn, stringConflict) {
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
  const value = literalValue(node);
  if (isComparableValue(value)) return { value, source: span(node) };
  return parameterReturn(fn, node, stringConflict) ?? { source: span(node), reason: 'Unsupported return expression' };
}

function literalValue(node) {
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
  return value;
}

// Keep the requested call separate from return evidence. Resolve its import
// only if this function is actually registered as a command.
function awaitedCall(fn) {
  const [parameter] = fn.parameters;
  if (fn.asteriskToken || fn.parameters.length !== 1 || !ts.isIdentifier(parameter.name) ||
    parameter.name.text === 'this' || parameter.initializer || parameter.dotDotDotToken) {
    return { reason: 'Expected a non-generator handler with one plain parameter' };
  }
  let expression = fn.body;
  if (ts.isBlock(expression)) {
    const [statement] = expression.statements;
    if (expression.statements.length !== 1 ||
      !(ts.isExpressionStatement(statement) || ts.isReturnStatement(statement)) || !statement.expression) {
      return { reason: 'Expected a single unconditional await' };
    }
    expression = statement.expression;
  }
  const awaited = unwrap(expression);
  if (!ts.isAwaitExpression(awaited)) return { reason: 'Expected a single unconditional await' };
  const source = span(awaited);
  const call = unwrap(awaited.expression);
  if (!ts.isCallExpression(call) || call.questionDotToken || !ts.isIdentifier(call.expression) ||
    call.expression.text === parameter.name.text ||
    (ts.isFunctionExpression(fn) && fn.name?.text === call.expression.text)) {
    return { reason: 'Expected a direct call to an imported function', source };
  }
  const args = call.arguments;
  const input = unwrap(args[0]);
  const options = unwrap(args[1]);
  if (args.length !== 2 || !ts.isIdentifier(input) || input.text !== parameter.name.text ||
    !ts.isObjectLiteralExpression(options)) {
    return { reason: 'Expected the handler parameter followed by an options object', source };
  }
  const fields = new Map();
  for (const field of options.properties) {
    if (!ts.isPropertyAssignment(field) || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) {
      return { reason: 'Expected explicit named options', source };
    }
    const key = field.name.text;
    const value = literalValue(unwrap(field.initializer));
    if (key === '__proto__' || fields.has(key) || !isComparableValue(value)) {
      return { reason: 'Expected unique options with primitive literal values', source };
    }
    fields.set(key, value);
  }
  return { source, local: call.expression.text, options: Object.fromEntries(fields) };
}

function describeHandler(declaration, stringConflict) {
  const fn = ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : declaration;
  const isAsync = fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
  const returnEvidence = isAsync || fn.asteriskToken
    ? { reason: 'Async or generator handler' } : directReturn(fn, stringConflict);
  return { handler: span(declaration), offset: declaration.getStart(), returnEvidence,
    call: isAsync ? awaitedCall(fn) : undefined };
}

// A var inside a loop or block can write the same binding as a module-level
// handler. Functions, static blocks and TS namespaces have their own var scope.
function isModuleVar(list) {
  return !(list.flags & ts.NodeFlags.BlockScoped) && !ts.findAncestor(list, node =>
    ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node) || ts.isModuleBlock(node));
}

// Resolve lexical bindings only when a possible registry write needs one.
// The checker sees just the parsed snapshot file, never the host filesystem.
function localChecker(source) {
  // TypeScript 5.9's internal allowNonTsExtensions keeps snapshot paths like
  // cli.TS eligible for binding without changing the case of their citations.
  const options = { target: source.languageVersion, allowJs: true, allowNonTsExtensions: true,
    noLib: true, noResolve: true, types: [] };
  return ts.createProgram([source.fileName], options, {
    getSourceFile: path => path === source.fileName ? source : undefined,
    fileExists: path => path === source.fileName,
    readFile: path => path === source.fileName ? source.text : undefined,
    getCanonicalFileName: path => path,
    getCurrentDirectory: () => '',
    getDefaultLibFileName: () => '',
    getNewLine: () => '\n',
    useCaseSensitiveFileNames: () => true,
    writeFile: () => {},
  }).getTypeChecker();
}

function receiverDeclarations(checker, receiver) {
  let symbol = checker.getSymbolAtLocation(receiver);
  // A parameter initializer runs outside the function body. TypeScript can
  // still resolve its references to a function declared inside that body.
  for (let node = receiver.parent; node && symbol; node = node.parent) {
    if (!ts.isParameter(node)) continue;
    const fn = node.parent;
    if (!('body' in fn) || !symbol.declarations?.some(d => d.parent === fn.body)) continue;
    if (ts.isFunctionExpression(fn) && fn.name?.text === receiver.text) return [fn];
    symbol = checker.resolveName(receiver.text, fn.parent, ts.SymbolFlags.Value, false);
  }
  return symbol?.declarations;
}

// A write makes the initializer unreliable. Prefer a gap to choosing which
// branch ran. Handler binding checks can also flag a shadowed name.
function checkBindings(source, info) {
  const { locals } = info;
  let checker;
  function writeTarget(node) {
    let target = unwrap(node);
    while (ts.isNonNullExpression(target)) target = unwrap(target.expression);
    return target;
  }
  function literalKey(node) {
    const sign = ts.isPrefixUnaryExpression(node) ? node.operator : undefined;
    const key = sign === undefined ? node : writeTarget(node.operand);
    const value = ts.isBigIntLiteral(key) ? BigInt(key.text.slice(0, -1)) : literalValue(key);
    if (sign === undefined) return value === undefined ? undefined : String(value);
    if (sign === ts.SyntaxKind.MinusToken && (typeof value === 'number' || typeof value === 'bigint')) {
      return String(-value);
    }
    if (sign === ts.SyntaxKind.PlusToken && typeof value === 'number') return String(value);
  }
  function recordWrite(target) {
    if (!info.tables.length) return;
    const property = ts.isPropertyAccessExpression(target);
    if (!property && !ts.isElementAccessExpression(target)) return;
    const receiver = writeTarget(target.expression);
    if (!ts.isIdentifier(receiver)) return;
    const key = property ? target.name.text : literalKey(writeTarget(target.argumentExpression));
    if (key === undefined) return;
    for (const { declaration, writes } of info.tables) {
      if (!writes || declaration.name.text !== receiver.text || writes.has(key)) continue;
      checker ??= localChecker(source);
      const bindings = receiverDeclarations(checker, receiver);
      if (bindings && !bindings.includes(declaration)) continue;
      writes.set(key, target);
    }
  }
  function invalidate(node) {
    const target = writeTarget(node);
    if (ts.isIdentifier(target) && locals.has(target.text)) locals.set(target.text, null);
    else if (ts.isArrayLiteralExpression(target) || ts.isArrayBindingPattern(target) ||
      ts.isObjectBindingPattern(target)) target.elements.forEach(invalidate);
    else if (ts.isObjectLiteralExpression(target)) target.properties.forEach(invalidate);
    else if (ts.isPropertyAssignment(target)) invalidate(target.initializer);
    else if (ts.isShorthandPropertyAssignment(target) || ts.isBindingElement(target)) invalidate(target.name);
    else if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) invalidate(target.expression);
    else recordWrite(target);
  }
  function visit(node) {
    info.stringConflict ||= mayRedefineString(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      invalidate(node.left);
    } else if (ts.isDeleteExpression(node)) {
      recordWrite(writeTarget(node.expression));
    } else if (ts.isVariableDeclarationList(node) && isModuleVar(node)) {
      const loop = ts.isForOfStatement(node.parent) || ts.isForInStatement(node.parent);
      for (const declaration of node.declarations) {
        if (!loop && !declaration.initializer) continue;
        const { name } = declaration;
        if (ts.isIdentifier(name) && locals.get(name.text) === declaration) continue;
        invalidate(name);
      }
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      invalidate(node.initializer);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      invalidate(node.operand);
    }
    ts.forEachChild(node, visit);
  }
  if (locals.size || info.tables.length) visit(source);
}

/**
 * Discover direct, top-level tables and follow explicit named relative imports
 * and re-exports. Runtime builders and computed keys remain unresolved.
 * @param {Map<string, string>} files Source text keyed by repository-relative path.
 * @param {string} [entry] Limit tables to this dispatcher, keeping all handler sources.
 * @param {boolean} [includeOffsets] Distinguish declarations that share a line in the same file.
 */
export function discoverCommands(files, entry, includeOffsets = false) {
  const commands = [];
  const gaps = [];
  const modules = new Map();
  const host = { fileExists: path => files.has(path), readFile: path => files.get(path) };
  const inScope = path => entry === undefined || path === entry;

  function gap(node, reason) {
    const { path, start: line } = span(node);
    gaps.push({ path, line, reason });
  }

  function readModule(path, reportGaps = true) {
    const info = modules.get(path) ?? parseModule(path);
    // An unreadable helper leaves an awaited call unknown. Report its parse
    // errors as discovery gaps only if we also need it for a registration.
    if (reportGaps && info.errors.length) {
      for (const error of info.errors) gaps.push(error);
      info.errors.length = 0;
    }
    return info;
  }

  function parseModule(path) {
    const source = ts.createSourceFile(path, files.get(path), ts.ScriptTarget.Latest, true);
    const info = { errors: [], tables: [], locals: new Map(), imports: new Map(), exports: new Map(),
      targets: new Map(), stringConflict: false };
    modules.set(path, info);
    if (source.isDeclarationFile) return info;
    // TypeScript 5.9 populates this field but omits it from the public SourceFile
    // type. If the compiler changes, never count a recovered tree as valid.
    const diagnostics = /** @type {ts.SourceFile & {parseDiagnostics?: readonly ts.DiagnosticWithLocation[]}} */
      (source).parseDiagnostics;
    if (!diagnostics) {
      info.errors.push({ path, line: 1, reason: 'TypeScript parser diagnostics unavailable' });
      return info;
    }
    if (diagnostics.length) {
      for (const error of diagnostics) {
        const line = source.getLineAndCharacterOfPosition(error.start).line + 1;
        info.errors.push({ path, line, reason: ts.flattenDiagnosticMessageText(error.messageText, '\n') });
      }
      return info;
    }

    // Duplicate names are ambiguous even if one of the targets is unsupported.
    function bind(bindings, name, target) {
      bindings.set(name, bindings.has(name) ? null : target);
    }
    function bindNames(bindings, statement, elements) {
      const from = statement.moduleSpecifier;
      if (from && !ts.isStringLiteral(from)) return;
      const location = span(statement);
      for (const item of elements) {
        if (!item.isTypeOnly) bind(bindings, item.name.text, {
          name: (item.propertyName ?? item.name).text, specifier: from?.text, source: location,
        });
      }
    }
    const localNames = new Set();
    for (const statement of source.statements) {
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      if (modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
      const exported = modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
        && !modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
      function define(id, declaration = null) {
        if (!ts.isIdentifier(id)) {
          for (const item of id.elements) if (ts.isBindingElement(item)) define(item.name);
          return;
        }
        const name = id.text;
        localNames.add(name);
        if (declaration) bind(info.locals, name, declaration);
        if (exported) bind(info.exports, name, declaration ? { name, source: span(statement, id) } : null);
      }
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        define(statement.name, statement);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const name = declaration.name;
          const value = unwrap(declaration.initializer);
          if (ts.isIdentifier(name) && inScope(path) && registryName.test(name.text)) {
            const writes = value && ts.isObjectLiteralExpression(value) ? new Map() : undefined;
            info.tables.push({ declaration, writes });
          }
          const fn = value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
          define(name, fn ? declaration : null);
        }
      } else if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
        if (statement.importClause?.name) bind(info.imports, statement.importClause.name.text, null);
        const bindings = statement.importClause?.namedBindings;
        if (!bindings) continue;
        if (ts.isNamedImports(bindings)) bindNames(info.imports, statement, bindings.elements);
        else bind(info.imports, bindings.name.text, null);
      } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause) {
        const clause = statement.exportClause;
        if (ts.isNamedExports(clause)) bindNames(info.exports, statement, clause.elements);
        else bind(info.exports, clause.name.text, null);
      } else if ((ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
        define(statement.name);
      }
    }
    for (const name of info.imports.keys()) {
      if (localNames.has(name)) info.imports.set(name, null);
    }
    // Without a dispatcher only named exports can become handlers, including aliases.
    if (!info.tables.length) {
      const exported = new Set();
      for (const binding of info.exports.values()) {
        if (binding && binding.specifier === undefined) exported.add(binding.name);
      }
      for (const name of info.locals.keys()) if (!exported.has(name)) info.locals.delete(name);
    }
    checkBindings(source, info);
    // Declaration identity matters until writes have been checked. Only keep
    // the source facts once the module is available to importing dispatchers.
    for (const [name, declaration] of info.locals) {
      if (declaration) info.locals.set(name, describeHandler(declaration, info.stringConflict));
    }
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
      return describeHandler(value, info.stringConflict);
    }
    if (!ts.isIdentifier(value)) return null;
    if (!info.imports.has(value.text)) return info.locals.get(value.text);
    const resolved = resolveImport(info, path, info.imports.get(value.text));
    if (!resolved) return null;
    const { target, reExports } = resolved;
    return reExports.length ? { ...target, reExports } : target;
  }

  function resolveImport(info, path, binding, { reportGaps = true } = {}) {
    const reExports = [];
    // Each cached binding identifies one name in one module. A chain can
    // legitimately revisit the same module through a different export.
    const seen = new Set();
    while (binding && !seen.has(binding)) {
      seen.add(binding);
      const { specifier, name } = binding;
      if (!/^\.\.?\//.test(specifier)) return null;
      if (!info.targets.has(specifier)) info.targets.set(specifier, importedPath(path, specifier));
      path = info.targets.get(specifier);
      if (!path || !files.has(path)) return null;
      info = readModule(path, reportGaps);
      const next = info.exports.get(name);
      if (!next) return null;
      if (next.specifier !== undefined) {
        reExports.push(next.source);
        binding = next;
      } else if (info.imports.has(next.name)) {
        // A separate import followed by a local export forwards the same binding.
        binding = info.imports.get(next.name);
        if (binding) reExports.push(next.source, binding.source);
      } else {
        const target = info.locals.get(next.name);
        return target && { target, name, reExports, exportSource: next.source };
      }
    }
    return null;
  }

  function resolveCall(path, call) {
    if (call.reason) return call;
    const info = modules.get(path);
    const binding = info.imports.get(call.local);
    const callee = resolveImport(info, path, binding, { reportGaps: false });
    const { source, options } = call;
    if (!callee) return { source, reason: 'Could not resolve the awaited named import' };
    const { target, name, reExports, exportSource } = callee;
    return {
      source, importSource: binding.source, exportSource, ...(reExports.length ? { reExports } : {}),
      value: { from: target.handler.path, name, options },
    };
  }

  for (const [path, text] of files) {
    if (!inScope(path)) continue;
    if (!/command|verbs|routes/i.test(text)) continue;
    const info = readModule(path);
    const registrations = [];
    const counts = new Map();
    for (const { declaration: table, writes } of info.tables) {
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
        const write = writes?.get(name);
        const target = write ? null : resolve(info, path, unwrap(handler));
        registrations.push({ name, declaration: span(row), target, write });
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    // Future imports need only the exported facts, never this syntax tree.
    info.tables.length = 0;
    for (const { name, declaration, target, write } of registrations) {
      const line = declaration.start;
      if (counts.get(name) > 1) {
        gaps.push({ path, line, reason: `Duplicate command "${name}"` });
      } else if (write) {
        gap(write, `Registry write may replace or delete "${name}"`);
      } else if (!target) {
        gaps.push({ path, line, reason: `Unresolved handler for "${name}"` });
      } else {
        const { call, offset, ...details } = target;
        if (call) details.callEvidence = resolveCall(target.handler.path, call);
        commands.push({ name, declaration, ...details, ...(includeOffsets && { offset }) });
        continue;
      }
      commands.push({ name, declaration, handler: null });
    }
  }
  return { commands, gaps };
}
