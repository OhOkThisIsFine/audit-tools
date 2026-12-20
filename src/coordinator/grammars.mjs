import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { Language, Parser } from 'web-tree-sitter';

const suffixes = {
  python: 'py pyi pyw', java: 'java', ruby: 'rb rake gemspec', rust: 'rs', go: 'go',
  c: 'c h', cpp: 'cc cp cpp cxx hh hpp hxx inl ipp tpp', php: 'php phtml',
  lua: 'lua rockspec', bash: 'sh bash', toml: 'toml', css: 'css', json: 'json', html: 'htm html',
};
const extensions = new Map();
for (const [language, list] of Object.entries(suffixes)) {
  for (const suffix of list.split(' ')) extensions.set('.' + suffix, language);
}
const interpreters = new Map([
  ['bash', 'bash'], ['sh', 'bash'], ['dash', 'bash'], ['python', 'python'],
  ['ruby', 'ruby'], ['php', 'php'], ['lua', 'lua'],
]);

export function grammarFor(path, text) {
  if (/\.(?:p?sql|pgsql)(?:\.in)?$/i.test(path)) return 'postgresql';
  const suffix = extname(path);
  if (suffix === '.C' || suffix === '.H') return 'cpp';
  // A .h file may declare C++ types. A C linkage guard alone is common in C.
  if (suffix === '.h' && /^[ \t]*(?:(?:inline\s+)?namespace\b|template\s*<|class\s+\w)/m.test(text)) return 'cpp';
  const known = extensions.get(suffix.toLowerCase());
  if (known || !text.startsWith('#!')) return known;
  const command = /^#![ \t]*(?:\S*\/)?(?:env[ \t]+(?:-S[ \t]+)?)?([a-z]+)[\d.]*(?=\s|$)/.exec(text);
  return command ? interpreters.get(command[1]) : undefined;
}

const resolve = createRequire(import.meta.url).resolve;
const grammars = new Map();
let ready;

async function load(language) {
  if (!Object.hasOwn(suffixes, language)) throw new Error('Unknown grammar: ' + language);
  await (ready ??= Parser.init());
  if (!grammars.has(language)) {
    const wasm = resolve('tree-sitter-wasms/out/tree-sitter-' + language + '.wasm');
    grammars.set(language, Language.load(wasm));
  }
  return grammars.get(language);
}

// The WASM interface exposes UTF-16 offsets. Native rows count only LF,
// whereas the physical ledger also recognizes lone CR and Unicode breaks.
function positions(text) {
  const starts = [0];
  for (const m of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) starts.push(m.index + m[0].length);
  return offset => {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (starts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

const bodies = new Set([
  'function_definition', 'function_declaration', 'method_declaration', 'constructor_declaration',
  'compact_constructor_declaration', 'static_initializer', 'lambda_expression', 'lambda',
  'function_item', 'closure_expression', 'async_block', 'func_literal', 'method', 'singleton_method',
  'arrow_function', 'anonymous_function_creation_expression', 'local_function_definition_statement',
  'function_definition_statement',
]);

function callable(language, node) {
  const type = node.type;
  if (language === 'ruby' && (type === 'block' || type === 'do_block')) return node.parent.type !== 'lambda';
  if (language === 'java' && type === 'block') return node.parent.type === 'class_body';
  if (!bodies.has(type)) return false;
  // Java and PHP abstract methods, Go prototypes and deleted C++ functions
  // still have declaration semantics, but no executable body to review.
  if (type === 'method_declaration' || type === 'function_declaration' ||
      (type === 'function_definition' && language === 'cpp')) return !!node.childForFieldName('body');
  return true;
}

function functionName(node) {
  let name = node.childForFieldName('name');
  // C and C++ wrap the name in a declarator, possibly through a pointer.
  if (!name) {
    name = node.childForFieldName('declarator');
    while (name) {
      const nested = name.childForFieldName('declarator');
      if (!nested) break;
      name = nested;
    }
    if (name && !/identifier$/.test(name.type)) return undefined;
  }
  return name?.text;
}

const invocations = new Set([
  'call', 'call_expression', 'method_invocation', 'function_call_expression', 'member_call_expression',
  'nullsafe_member_call_expression', 'scoped_call_expression', 'object_creation_expression', 'new_expression', 'command',
]);

// Follow only fields that identify a static callee. In particular, a call
// returning another callable must not be counted twice as the same target.
function callName(node) {
  const field = name => node.childForFieldName(name);
  let target = field('function') ?? field('method') ?? field('name') ?? field('type');
  if (!target && node.type === 'object_creation_expression') target = node.firstNamedChild;
  switch (target?.type) {
    case 'attribute': target = target.childForFieldName('attribute'); break;
    case 'field_expression':
    case 'selector_expression': target = target.childForFieldName('field'); break;
    case 'qualified_identifier':
    case 'scoped_identifier': target = target.childForFieldName('name'); break;
    case 'variable': target = target.childForFieldName('method') ?? target.childForFieldName('field') ??
        target.childForFieldName('name'); break;
    case 'command_name': target = target.firstNamedChild; break;
  }
  return target && ['identifier', 'field_identifier', 'type_identifier', 'name', 'word'].includes(target.type)
    ? target.text : '';
}

// Keep the named constructs and operands, including distinct terms on a
// single line. Pure grouping nodes and comments already have line coverage.
const containers = new Set([
  'block', 'block_body', 'body_statement', 'class_body', 'compound_statement',
  'expression_statement', 'declaration_list', 'field_declaration_list', 'parameters',
  'formal_parameters', 'parameter_list', 'argument_list', 'arguments', 'expression_list',
  'string_content', 'string_start', 'string_end',
]);

function walk(tree, language, { path, text }, add, dependencies) {
  const position = positions(text);
  const diagnostics = new Set();
  const cursor = tree.walk();
  try {
    for (;;) {
      const type = cursor.nodeType;
      const error = type === 'ERROR' || cursor.nodeIsMissing;
      if (error || (cursor.currentDepth && cursor.nodeIsNamed && !type.endsWith('comment'))) {
        const start = cursor.startIndex, end = cursor.endIndex;
        const first = position(start), last = position(Math.max(start, end - 1));
        const span = first.line + ':' + first.column + '-' + last.line + ':' + last.column;
        if (error) {
          const reason = cursor.nodeIsMissing ? 'missing ' + type : 'parse error';
          diagnostics.add(path + ':' + span + ' ' + language + ' ' + reason);
        } else if (start < end) {
          if ((language === 'html' && type === 'raw_text') ||
              (language === 'php' && type === 'text' && text.slice(start, end).trim())) {
            diagnostics.add(path + ':' + span + ' ' + language + ' embedded language');
          }
          const node = cursor.currentNode;
          if (callable(language, node)) {
            const name = functionName(node);
            // A recovered empty identifier still has a place in the inventory label.
            const label = name === undefined ? type : type + ' ' + name;
            add('function', first.line, last.line, label + ' ' + span);
            dependencies?.definitions.push([name?.split('::').at(-1) ?? '', path, first.line, last.line]);
          } else if (!containers.has(type)) {
            add('expression', first.line, last.line, type + ' ' + span);
            if (dependencies && invocations.has(type)) {
              const name = callName(node);
              if (name) dependencies.calls.push([name, path, first.line, last.line]);
            }
          }
        }
      }
      if (cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) return [...diagnostics];
    }
  } finally {
    cursor.delete();
  }
}

// PostgreSQL reports UTF-8 byte offsets. Convert each slice once, including
// gaps between statements, so non-ASCII literals cannot shift later spans.
async function sqlStatements({ path, text }, add, dependencies) {
  const { parse } = await import('libpg-query');
  const { stmts } = await parse(text);
  const bytes = Buffer.from(text);
  const position = positions(text);
  let byte = 0, offset = 0;
  function advance(to) {
    if (to < byte || to > bytes.length) throw new Error('Invalid SQL statement bounds');
    offset += bytes.toString('utf8', byte, to).length;
    byte = to;
    return offset;
  }
  for (const { stmt, stmt_location: start = 0, stmt_len } of stmts) {
    const first = position(advance(start));
    const end = stmt_len ? start + stmt_len : bytes.length;
    const last = position(advance(end) - 1);
    const declaration = 'CreateFunctionStmt' in stmt ? stmt.CreateFunctionStmt : undefined;
    const name = declaration?.funcname.map(n => 'String' in n ? n.String.sval : '').join('.');
    const label = Object.keys(stmt)[0] + (name ? ' ' + name : '');
    const span = first.line + ':' + first.column + '-' + last.line + ':' + last.column;
    const body = declaration || 'DoStmt' in stmt;
    add(body ? 'function' : 'expression', first.line, last.line, label + ' ' + span);
    if (body) dependencies?.definitions.push([name ?? '', path, first.line, last.line]);
  }
  return [];
}

export async function scanGrammar(language, file, add, dependencies = undefined) {
  if (language === 'postgresql') return sqlStatements(file, add, dependencies);
  const grammar = await load(language);
  const parser = new Parser();
  try {
    parser.setLanguage(grammar);
    const tree = parser.parse(file.text);
    if (!tree) return [file.path + ': incomplete ' + language + ' parse'];
    try {
      return walk(tree, language, file, add, dependencies);
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}
