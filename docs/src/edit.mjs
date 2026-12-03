// Loc-anchored edits. The inspector never reprints the module: it replaces the
// exact range of one clause and leaves every other byte — comments, alignment,
// the line you were reading — untouched. `arcod check` is the gate: an edit
// that does not compile is reverted before it reaches disk.

const NAME_LIST = /^[A-Za-z_][A-Za-z0-9_]*(\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*$/;
const EFFECT_LIST = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*(\s*,\s*[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*)*$/;
const ROUTE = /^[A-Z][A-Z]*\s+\/\S*$/;

export const EDITABLE = ['route', 'errors', 'effects', 'returns', 'pre', 'post', 'onerror'];

// A type is not a clause line: it lives after `->` in the operation header, so
// it gets its own range finder. Permissive on purpose — `arcod check` is the
// judge of whether the type exists; this only keeps the file from being mangled.
function looksLikeType(value, opts = {}) {
  const text = String(value ?? '').trim();
  if (!text || text.length > 400) return false;
  if (/;/.test(text)) return false;
  if (!opts.multiline && /\n/.test(text)) return false;
  if (!/^[A-Za-z_{]/.test(text)) return false;
  let depth = 0;
  for (const char of text) {
    if (char === '{' || char === '<' || char === '(') depth += 1;
    else if (char === '}' || char === '>' || char === ')') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

export function returnsRange(opText) {
  const arrow = opText.indexOf('->');
  if (arrow === -1) return null;
  let i = arrow + 2;
  while (i < opText.length && (opText[i] === ' ' || opText[i] === '\t')) i += 1;
  const start = i;
  if (opText[i] === '{') {
    let depth = 0;
    for (; i < opText.length; i += 1) {
      if (opText[i] === '{') depth += 1;
      else if (opText[i] === '}') {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
    }
  } else {
    while (i < opText.length && /[A-Za-z0-9_<>,.| ?\t]/.test(opText[i])) i += 1;
  }
  let end = i;
  while (end > start && (opText[end - 1] === ' ' || opText[end - 1] === '\t')) end -= 1;
  return { start, end };
}

const FIELD = {
  route: {
    label: 'route',
    validate(value) {
      if (!ROUTE.test(value)) throw new Error('route must look like "POST /v1/orders"');
      return JSON.stringify(value);
    },
    format(value) {
      return JSON.stringify(value);
    },
  },
  errors: {
    label: 'errors',
    validate(value) {
      // `none` is a statement, not an empty field: the operation answers no
      // named error. Kept legal so clearing the list in the inspector has
      // exactly one spelling instead of a trailing comma.
      if (value === 'none') return value;
      if (!NAME_LIST.test(value)) throw new Error('errors must be a comma-separated list: Invalid, NotFound');
      return value;
    },
    format(value) {
      return value;
    },
  },
  effects: {
    label: 'effects',
    validate(value) {
      if (value === 'none') return value;
      if (!EFFECT_LIST.test(value)) throw new Error('effects are alias.name, comma-separated: store.insert, uuid.new');
      return value;
    },
    format(value) {
      return value;
    },
  },
  returns: {
    label: 'returns',
    validate(value) {
      if (!looksLikeType(value)) throw new Error('returns must be a type: Task, Task?, list<Task>, { id: uuid }');
      return value;
    },
    format(value) {
      return value;
    },
  },
};

export function isEditable(field) {
  // The list, not the FIELD table: `pre`/`post` are editable without being
  // spliced by applyEdit.
  return EDITABLE.includes(field);
}

// The clause keyword as the first thing on its line, inside the node's own
// range. Searching the node slice (not the module) keeps a `route:` from
// another operation out of reach.
export function clauseRange(opText, field) {
  const re = new RegExp('(^|\\n)([ \\t]*)' + field + ':[ \\t]*', 'g');
  const match = re.exec(opText);
  if (!match) return null;
  const start = match.index + match[0].length;
  const lineEnd = opText.indexOf('\n', start);
  const limit = lineEnd === -1 ? opText.length : lineEnd;

  if (field === 'route') {
    const quoted = /^"[^"]*"/.exec(opText.slice(start, limit));
    if (quoted) return { start, end: start + quoted[0].length };
    let end = limit;
    while (end > start && !/\S/.test(opText[end - 1])) end -= 1;
    return { start, end };
  }

  let end = limit;
  const line = opText.slice(start, limit);
  const comment = line.indexOf('//');
  if (comment !== -1) end = start + comment;
  while (end > start && !/\S/.test(opText[end - 1])) end -= 1;
  return { start, end };
}

// The inspector asks before it writes: the same rule that gates an edit also
// greys out the save button, so a typo is refused where it was typed instead of
// coming back as a server error.
export function validateValue(field, value) {
  const trimmed = String(value ?? '').trim();
  if (EXPR_FIELDS.includes(field)) {
    // pre/post are expressions and have no FIELD entry on purpose.
    if (!looksLikeExpression(trimmed)) {
      throw new Error('a clause is one expression: result != null, title != null');
    }
    return;
  }
  const spec = FIELD[field];
  if (!spec) throw new Error('field "' + field + '" is not editable');
  if (trimmed === '') throw new Error(field + ' cannot be empty — remove the clause instead');
  spec.validate(trimmed);
}

// Indentation of the line around an offset, so a clause inserted into an
// operation lines up with the clauses the author already wrote.
export function lineIndent(source, offset) {
  const start = source.lastIndexOf('\n', offset) + 1;
  return /^[ \t]*/.exec(source.slice(start, start + 120))[0];
}

function clauseIndent(opText) {
  const close = opText.lastIndexOf('}');
  if (close === -1) return null;
  return lineIndent(opText, close) + '  ';
}

function insertClause(opText, field, trimmed, spec, opts) {
  const close = opText.lastIndexOf('}');
  if (close === -1) throw new Error('this node has no body to add a "' + field + '" clause to');
  const line = clauseIndent(opText) ?? opts.indent ?? '  ';
  const clause = line + field + ': ' + spec.format(trimmed);
  // The new clause goes after the clauses the author already wrote, on its own
  // line, at their indent — not against the opening brace where it would read
  // as a header.
  const lineStart = opText.lastIndexOf('\n', close) + 1;
  if (lineStart > 0) {
    return {
      text: opText.slice(0, lineStart) + clause + '\n' + opText.slice(lineStart),
      changed: true,
      before: '',
      after: trimmed,
    };
  }
  // A one-line operation has no line to insert into, so the block becomes two.
  const open = opText.lastIndexOf('{', close);
  return {
    text: opText.slice(0, open + 1) + '\n' + clause + '\n' + opText.slice(open + 1).replace(/^[ \t]*/, ''),
    changed: true,
    before: '',
    after: trimmed,
  };
}

export function applyEdit(opText, field, value, opts = {}) {
  // An expression clause is spliced against the module by applyClauseEdit: its
  // range is the expression, not the rest of the line, so this path is wrong
  // for it by construction.
  if (field === 'pre' || field === 'post') {
    throw new Error('"' + field + '" is an expression clause — use applyClauseEdit');
  }
  const spec = FIELD[field];
  if (!spec) throw new Error('field "' + field + '" is not editable');
  const trimmed = String(value ?? '').trim();
  if (trimmed === '') {
    // Removing a clause is a line delete: `errors:` with nothing after it does
    // not parse, and leaving the line behind would make the inspector lie.
    if (field === 'returns') throw new Error('returns cannot be removed here');
    const gone = clauseRange(opText, field);
    if (!gone) return { text: opText, changed: false, before: '', after: '' };
    const start = opText.lastIndexOf('\n', gone.start) + 1;
    const newline = opText.indexOf('\n', gone.end);
    const end = newline === -1 ? opText.length : newline + 1;
    return {
      text: opText.slice(0, start) + opText.slice(end),
      changed: true,
      before: opText.slice(start, end).replace(/\s+$/, ''),
      after: '',
    };
  }
  spec.validate(trimmed);
  const range = field === 'returns' ? returnsRange(opText) : clauseRange(opText, field);
  if (!range) {
    if (field === 'returns') throw new Error('this operation has no return type to edit');
    return insertClause(opText, field, trimmed, spec, opts);
  }
  const before = opText.slice(range.start, range.end);
  const after = spec.format(trimmed);
  if (before === after) return { text: opText, changed: false, before, after };
  return {
    text: opText.slice(0, range.start) + after + opText.slice(range.end),
    changed: true,
    before,
    after,
  };
}

export function spliceModule(source, loc, newText) {
  if (!loc || loc.offset == null || loc.end == null) {
    throw new Error('this node carries no source offsets');
  }
  if (loc.offset < 0 || loc.end > source.length || loc.end < loc.offset) {
    throw new Error('node range is outside the file — reload the spec');
  }
  return source.slice(0, loc.offset) + newText + source.slice(loc.end);
}

// A node's current value as the inspector shows it: the edit box starts from
// what the compiler read, not from what the graph guessed.
export function fieldValue(details, field) {
  if (field === 'route' || field === 'returns') return details[field] ?? '';
  const list = details[field];
  return Array.isArray(list) ? list.join(', ') : '';
}

// ------------------------------------------------------------------ structure
// Adding and removing an operation is still a range edit: the new block is
// inserted before the service's closing brace at the same indentation as its
// neighbours, and a delete removes exactly the lines the operation occupied.

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TYPE = /^[A-Za-z_][A-Za-z0-9_]*\??$/;
const SERVICE_ROUTE = /^[A-Z][A-Z]*\s+\/\S*$/;

export function validateOperation(input) {
  const name = String(input.name ?? '').trim();
  const route = String(input.route ?? '').trim();
  const returns = String(input.returns ?? '').trim() || 'string';
  if (!IDENT.test(name)) throw new Error('operation name must be an identifier: create, placeOrder');
  if (!SERVICE_ROUTE.test(route)) throw new Error('route must look like "POST /v1/orders"');
  if (!TYPE.test(returns)) throw new Error('returns must be a type name, optionally "?": Task, Task?, string');
  return { name, route, returns };
}

export function operationBlock({ name, route, returns }, indent) {
  const inner = indent + '  ';
  return [
    indent + 'public op ' + name + '() -> ' + returns + ' {',
    inner + 'route: ' + JSON.stringify(route),
    indent + '}',
  ].join('\n');
}

// The block goes inside `contract { ... }`, not at the end of the service: a
// service may also hold rules and examples, and an operation after those is a
// parse error. Brace counting has to skip strings and // comments, because a
// route or a clause can contain either.
export function findBlock(source, service, keyword) {
  const slice = source.slice(service.loc.offset, service.loc.end);
  const match = new RegExp('(^|[\n])[ \t]*' + keyword + '[ \t]*[{]').exec(slice);
  if (!match) return null;
  const open = service.loc.offset + match.index + match[0].length - 1;
  let depth = 0;
  for (let i = open; i < service.loc.end; i += 1) {
    const char = source[i];
    if (char === '"') {
      i += 1;
      while (i < service.loc.end && source[i] !== '"') {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { open, close: i };
    }
  }
  return null;
}

export function addOperation(source, service, input) {
  const operation = validateOperation(input);
  const existing = (service.contract ?? []).map((member) => member.name);
  if (existing.includes(operation.name)) {
    throw new Error('the service already has an operation named ' + operation.name);
  }
  if (!service.loc || service.loc.offset == null) throw new Error('the service carries no source offsets');

  const contract = findBlock(source, service, 'contract');
  if (!contract) throw new Error('this service has no contract block to add an operation to');

  // The indent is read from a real member's line, not from its column: an
  // operation's Loc starts at `op`, so `public ` would be counted as indent.
  const firstMember = (service.contract ?? [])[0];
  const indent = firstMember
    ? (() => {
        const lineStart = source.lastIndexOf('\n', firstMember.loc.offset) + 1;
        return /^[ \t]*/.exec(source.slice(lineStart, lineStart + 64))[0];
      })()
    : (() => {
        // No members yet: one level in from the `contract {` line.
        const contractLine = source.lastIndexOf('\n', contract.open) + 1;
        return /^[ \t]*/.exec(source.slice(contractLine, contractLine + 64))[0] + '  ';
      })();

  const lineStart = source.lastIndexOf('\n', contract.close) + 1;
  const before = source.slice(0, lineStart);
  const separator = before.endsWith('\n\n') ? '' : '\n';
  const block = operationBlock(operation, indent || '    ');
  const text = before + separator + block + '\n' + source.slice(lineStart);
  return { text, operation, added: 'op:' + service.name + '.' + operation.name };
}

// One block, whole lines, plus exactly one of the blank lines around it. Used
// for an operation, an example, anything the AST locates as a declaration.
export function deleteBlock(source, loc) {
  if (!loc || loc.offset == null) throw new Error('the block carries no source offsets');
  let start = source.lastIndexOf('\n', loc.offset) + 1;
  let end = source.indexOf('\n', loc.end);
  end = end === -1 ? source.length : end + 1;

  // Remove the blank line that separated the block from its neighbour — one of
  // them, never both: the gap above the next operation belongs to the file.
  // Taking the right side when there is one, the left otherwise, is what makes
  // add-then-delete restore the file byte for byte.
  const blankBefore = start >= 2 && source[start - 1] === '\n' && source[start - 2] === '\n';
  const blankAfter = source[end] === '\n';
  if (blankAfter && !blankBefore) end += 1;
  else if (blankBefore && !blankAfter) start -= 1;

  if (start < 0 || end <= start) throw new Error('cannot locate the block text');
  return { text: source.slice(0, start) + source.slice(end), removed: source.slice(start, end) };
}

export function deleteOperation(source, member) {
  if (!member?.loc || member.loc.offset == null) throw new Error('the operation carries no source offsets');
  return deleteBlock(source, member.loc);
}

// Several blocks in one transaction. Offsets come from one AST, so they are cut
// from the end backwards: a later cut never moves an earlier one.
export function deleteBlocks(source, locs) {
  const ordered = [...locs].sort((a, b) => b.offset - a.offset);
  let text = source;
  const removed = [];
  for (const loc of ordered) {
    const cut = deleteBlock(text, loc);
    text = cut.text;
    removed.push(cut.removed);
  }
  return { text, removed };
}

// An example is the usual reason `arcod check` refuses to drop an operation, so
// the reason is read from the tree instead of parsed back out of a diagnostic
// message: a call whose callee is that name. Only calls — a local named the same
// is not a reference to the operation.
function callsOperation(node, opName) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((entry) => callsOperation(entry, opName));
  if (node.kind === 'call' && node.callee?.kind === 'ident' && node.callee.name === opName) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'kind') continue;
    if (callsOperation(value, opName)) return true;
  }
  return false;
}

export function examplesCalling(service, opName) {
  return (service?.examples ?? []).filter((example) => callsOperation(example, opName));
}

// ---------------------------------------------------------------- examples
// An example is statements, not fields: `when { }` holds the steps, `then { }`
// the assertion. What the canvas may splice is exactly what is one range — the
// name token, the block itself, and the body of `then` when it holds one
// statement. A two-statement `then` is not "the assertion", so it stays
// read-only instead of quietly losing a line.

const EXAMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Brace matching that skips strings and // comments, because a route or a clause
// can contain either.
function matchingBrace(source, open, limit) {
  let depth = 0;
  for (let i = open; i < limit; i += 1) {
    const char = source[i];
    if (char === '"') {
      i += 1;
      while (i < limit && source[i] !== '"') {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function exampleNameRange(source, example) {
  if (!example?.loc || example.loc.offset == null) throw new Error('the example carries no source offsets');
  const lineStart = source.lastIndexOf('\n', example.loc.offset) + 1;
  const head = source.slice(lineStart, Math.min(example.loc.end, lineStart + 200));
  const match = /^[ \t]*example[ \t]+([A-Za-z_][A-Za-z0-9_]*)/.exec(head);
  if (!match) throw new Error('cannot find the example name in the source');
  const offset = lineStart + match.index + match[0].length - match[1].length;
  return { offset, end: offset + match[1].length, name: match[1] };
}

export function renameExample(source, example, newName) {
  const name = String(newName ?? '').trim();
  if (!EXAMPLE_NAME.test(name)) throw new Error('example name must be an identifier: ping_ok, rejectsEmpty');
  const range = exampleNameRange(source, example);
  if (range.name === name) return { changed: false, text: source, to: name, from: range.name };
  return {
    changed: true,
    text: source.slice(0, range.offset) + name + source.slice(range.end),
    to: name,
    from: range.name,
  };
}

export function deleteExample(source, example) {
  if (!example?.loc || example.loc.offset == null) throw new Error('the example carries no source offsets');
  return deleteBlock(source, example.loc);
}

// The inner text of `then { ... }`, trimmed of the whitespace that belongs to
// the block. The compiler's own Loc for a binary expression stops at the first
// primary (measured: `page.items[0].id == task` comes back as `page`), so the
// range is taken from the block, not from the expression node.
export function thenBody(source, example) {
  if (!example?.loc || example.loc.offset == null) throw new Error('the example carries no source offsets');
  const slice = source.slice(example.loc.offset, example.loc.end);
  const match = /(^|[\s])then[ \t]*\{/.exec(slice);
  if (!match) throw new Error('this example has no then block');
  const open = example.loc.offset + match.index + match[0].length - 1;
  const close = matchingBrace(source, open, example.loc.end);
  if (close === -1) throw new Error('cannot find the end of the then block');
  const inner = source.slice(open + 1, close);
  const lead = /^\s*/.exec(inner)[0].length;
  const trail = /\s*$/.exec(inner)[0].length;
  const offset = open + 1 + lead;
  const end = Math.max(offset, close - trail);
  return { offset, end, text: source.slice(offset, end), open, close };
}

export function setExampleThen(source, example, expression) {
  const entries = example.then ?? [];
  if (entries.length !== 1) {
    throw new Error(
      'this example has ' +
        entries.length +
        ' assertions in then — which one should change? edit the body in your editor',
    );
  }
  const next = String(expression ?? '').trim();
  if (!next) throw new Error('an assertion cannot be empty');
  if (next.includes('\n')) throw new Error('an assertion is one line');
  const body = thenBody(source, example);
  if (body.text === next) return { changed: false, text: source, before: body.text, after: next };
  return {
    changed: true,
    text: source.slice(0, body.offset) + next + source.slice(body.end),
    before: body.text,
    after: next,
  };
}

// A value the canvas can honestly invent for a parameter. Anything else — a
// record, an enum, a domain type — is a value the tool does not know, and making
// one up would be inventing the spec rather than editing it.
function defaultArgument(type) {
  if (!type) return null;
  if (type.kind === 'optional') return 'null';
  if (type.kind !== 'named') return null;
  switch (type.name) {
    case 'string':
      return '""';
    case 'int':
    case 'number':
    case 'float':
    case 'decimal':
      return '0';
    case 'bool':
      return 'false';
    default:
      return null;
  }
}

export function addExample(source, service, { name, op } = {}) {
  const exampleName = String(name ?? '').trim();
  if (!EXAMPLE_NAME.test(exampleName)) throw new Error('example name must be an identifier: ping_ok, rejectsEmpty');
  const existing = (service.examples ?? []).map((example) => example.name);
  if (existing.includes(exampleName)) throw new Error('the service already has an example named ' + exampleName);

  let callLine = null;
  if (op) {
    const member = (service.contract ?? []).find((m) => m.name === op);
    if (!member) throw new Error('no operation named ' + op + ' in ' + service.name);
    const args = [];
    for (const param of member.params ?? []) {
      const value = defaultArgument(param.type);
      if (value == null) {
        throw new Error(
          'the canvas will not invent a value for ' +
            param.name +
            ': ' +
            (param.type?.name ?? param.type?.kind ?? '?') +
            ' — create the example empty and write the call yourself',
        );
      }
      args.push(value);
    }
    const call = member.name + '(' + args.join(', ') + ')';
    const returns = member.returns;
    const voidish = !returns || (returns.kind === 'named' && (returns.name === 'void' || returns.name === 'null'));
    callLine = voidish ? call : 'let result = ' + call;
  }

  const block = findBlock(source, service, 'examples');
  const sibling = (service.examples ?? [])[0];
  const indent = sibling
    ? (() => {
        const lineStart = source.lastIndexOf('\n', sibling.loc.offset) + 1;
        return /^[ \t]*/.exec(source.slice(lineStart, lineStart + 64))[0];
      })()
    : null;

  const body = [
    'example ' + exampleName + ' {',
    '  when {',
    callLine ? '    ' + callLine : null,
    '  }',
    '  then {',
    '    true',
    '  }',
    '}',
  ].filter((line) => line !== null);

  if (block) {
    const inner = indent ?? (() => {
      const lineStart = source.lastIndexOf('\n', block.open) + 1;
      return /^[ \t]*/.exec(source.slice(lineStart, lineStart + 64))[0] + '  ';
    })();
    const lines = body.map((line) => inner + line);
    return addLinesBeforeClose(source, block, lines.join('\n'), service.name + '.' + exampleName);
  }

  const contract = findBlock(source, service, 'contract');
  if (!contract) throw new Error('this service has neither an examples block nor a contract to put one next to');
  const serviceLine = source.lastIndexOf('\n', contract.open) + 1;
  const serviceIndent = /^[ \t]*/.exec(source.slice(serviceLine, serviceLine + 64))[0];
  const inner = serviceIndent + '  ';
  const lines = body.map((line) => inner + line);
  // The new block sits at the same indentation as the contract it follows.
  const text = [serviceIndent + 'examples {', ...lines, serviceIndent + '}'].join('\n');
  // After the contract block, not before its closing brace: the line that ends
  // is the one with the brace on it.
  const contractLine = source.indexOf('\n', contract.close);
  const insertAt = contractLine === -1 ? source.length : contractLine + 1;
  const before = source.slice(0, insertAt);
  const separator = before.endsWith('\n\n') ? '' : '\n';
  // The blank line that used to separate the contract from the service brace
  // now separates it from the new block — it is moved, not duplicated.
  let rest = source.slice(insertAt);
  if (rest.startsWith('\n')) rest = rest.slice(1);
  return {
    text: before + separator + text + '\n' + rest,
    added: 'example:' + service.name + '.' + exampleName,
  };
}

// The same insert as an operation: whole lines before the block's closing brace,
// with one blank line of separation and never two.
function addLinesBeforeClose(source, block, text, added) {
  const closeLineStart = source.lastIndexOf('\n', block.close) + 1;
  const before = source.slice(0, closeLineStart);
  const separator = before.endsWith('\n\n') ? '' : '\n';
  return {
    text: before + separator + text + '\n' + source.slice(closeLineStart),
    added: 'example:' + added,
  };
}

// ------------------------------------------------------- types and workflows
// Both are whole declarations rather than one range, so both are inserts at a
// place the module already established: after the last type, after the last
// workflow. Appending at the end of the file would put a type below the services
// that use it, and a workflow above the environments that bind it.

function lineEndAfter(source, offset) {
  const newline = source.indexOf('\n', offset);
  return newline === -1 ? source.length : newline;
}

export function addType(source, ast, name, definition) {
  const typeName = String(name ?? '').trim();
  const body = String(definition ?? '').trim();
  if (!IDENT.test(typeName)) throw new Error('a type name is an identifier: Task, TaskId');
  if (!looksLikeType(body, { multiline: true })) {
    throw new Error('a type must be a type expression: uuid, list<Task>, { id: uuid }');
  }
  const taken = [
    ...(ast?.types ?? []),
    ...(ast?.errors ?? []),
    ...(ast?.enums ?? []),
    ...(ast?.services ?? []),
  ].some((decl) => decl.name === typeName);
  if (taken) throw new Error('the module already declares ' + typeName);

  const block = 'type ' + typeName + ' = ' + body + '\n';
  const types = ast?.types ?? [];
  if (types.length > 0) {
    const last = types[types.length - 1];
    const at = lineEndAfter(source, last.loc.end) + 1;
    return { text: source.slice(0, at) + block + source.slice(at), added: 'type:' + typeName };
  }
  const anchor = /^(?:external\s+)?(?:service|error|enum|workflow)\s/m.exec(source);
  if (anchor) {
    return { text: source.slice(0, anchor.index) + block + '\n' + source.slice(anchor.index), added: 'type:' + typeName };
  }
  const base = source.endsWith('\n') ? source : source + '\n';
  return { text: base + '\n' + block, added: 'type:' + typeName };
}

const CRON = /^[0-9*/,\-]+(\s+[0-9*/,\-]+){4}$/;

export function addWorkflow(source, ast, name, schedule) {
  const workflowName = String(name ?? '').trim();
  const cron = String(schedule ?? '').trim();
  if (!IDENT.test(workflowName)) throw new Error('a workflow name is an identifier: Nightly, Cleanup');
  if (!CRON.test(cron)) throw new Error('a cron trigger is five fields: 0 3 * * *');
  if ((ast?.workflows ?? []).some((w) => w.name === workflowName)) {
    throw new Error('the module already has a workflow named ' + workflowName);
  }
  const block = 'workflow ' + workflowName + ' {\n  trigger cron("' + cron + '")\n}\n';
  const workflows = ast?.workflows ?? [];
  if (workflows.length > 0) {
    const last = workflows[workflows.length - 1];
    const at = lineEndAfter(source, last.loc.end) + 1;
    return { text: source.slice(0, at) + '\n' + block, added: 'workflow:' + workflowName };
  }
  const base = source.endsWith('\n') ? source : source + '\n';
  return { text: base + '\n' + block, added: 'workflow:' + workflowName };
}

// --------------------------------------------------------------- naming + new

// References to an operation live in three places: the declaration, saga or
// workflow steps that call it by name, and examples that call it as a function.
// All three are rewritten as ranges on the original text and applied from the
// end backwards, so a longer or shorter name cannot shift an offset under us.
export function renameOperation(source, service, member, newName) {
  const oldName = member.name;
  const name = String(newName ?? '').trim();
  if (!IDENT.test(name)) throw new Error('operation name must be an identifier: create, placeOrder');
  if (name === oldName) return { text: source, changed: false, from: oldName, to: oldName };
  if ((service.contract ?? []).some((m) => m.name === name)) {
    throw new Error('the service already has an operation named ' + name);
  }

  const head = source.slice(member.loc.offset, Math.min(member.loc.end, member.loc.offset + 400));
  const match = /^\s*(?:public\s+)?(?:op|job)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(head);
  if (!match) throw new Error('cannot find the declaration of ' + oldName);
  const nameAt = member.loc.offset + match.index + match[0].length - match[1].length;
  const edits = [{ start: nameAt, end: nameAt + oldName.length, text: name }];

  const quoted = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const refRe = new RegExp('(\\b(?:call|compensate):[ \\t]*)([A-Za-z_][A-Za-z0-9_]*\\.)?' + quoted + '\\b', 'g');
  for (const found of source.matchAll(refRe)) {
    const qualifier = found[2] ? found[2].slice(0, -1) : null;
    if (qualifier && qualifier !== service.name) continue;
    const start = found.index + found[1].length;
    const end = found.index + found[0].length;
    edits.push({ start, end, text: (qualifier ? service.name + '.' : '') + name });
  }

  // Examples call the operation, and the service's own examples block is the
  // scope: a same-named operation in another service is out of reach here.
  const examples = findBlock(source, service, 'examples');
  if (examples) {
    const body = source.slice(examples.open, examples.close);
    const callRe = new RegExp('\\b' + quoted + '\\b(?=\\s*\\()', 'g');
    for (const found of body.matchAll(callRe)) {
      const start = examples.open + found.index;
      edits.push({ start, end: start + oldName.length, text: name });
    }
  }

  edits.sort((a, b) => b.start - a.start);
  let text = source;
  for (const edit of edits) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return { text, changed: true, from: oldName, to: name };
}

export function validateService(input) {
  const name = String(input.name ?? '').trim();
  const route = String(input.route ?? '').trim() || 'POST /v1/' + name.toLowerCase();
  if (!IDENT.test(name)) throw new Error('service name must be an identifier: Billing');
  if (!/^[A-Z][A-Za-z0-9_]*$/.test(name)) throw new Error('a service name starts with an upper-case letter: Billing');
  if (!SERVICE_ROUTE.test(route)) throw new Error('route must look like "POST /v1/orders"');
  return { name, route };
}

export function addService(source, ast, input) {
  const service = validateService(input);
  if ((ast.services ?? []).some((s) => s.name === service.name)) {
    throw new Error('the module already has a service named ' + service.name);
  }
  const route = JSON.stringify(service.route);
  const block = [
    'service ' + service.name + ' : http {',
    '  contract {',
    '    public op ping() -> string {',
    '      route: ' + route,
    '    }',
    '  }',
    '}',
  ].join('\n');

  // A new service goes after the last one, not at the end of the file:
  // environments and deploys follow the services and must stay below them.
  const services = (ast.services ?? []).filter((s) => s.loc && s.loc.end != null);
  const last = services[services.length - 1];
  if (last) {
    const after = last.loc.end;
    const trimmed = source.slice(after).replace(/^\n+/, '');
    const tail = trimmed.length > 0 ? '\n\n' + trimmed : '\n';
    return {
      text: source.slice(0, after) + '\n\n' + block + tail,
      added: 'svc:' + service.name,
      service,
    };
  }
  const base = source.endsWith('\n') ? source : source + '\n';
  return { text: base + '\n' + block + '\n', added: 'svc:' + service.name, service };
}
// A type name is referenced as a type: field types, parameters, returns, nested
// generics. The compiler tags every one of those as a `named` node with its own
// range, so the rename is collected from the AST and never from a regex over the
// file — a comment that mentions the type is not a reference, and rewriting it
// would be a lie. The one exception is a rule path (`unique Task.title`), where
// the tree keeps the string and the position has to be found on the line.
export function renameType(source, decl, newName, ast) {
  const oldName = decl.name;
  const name = String(newName ?? '').trim();
  if (!IDENT.test(name)) throw new Error('type name must be an identifier: Task, TaskId');
  if (name === oldName) return { text: source, changed: false, from: oldName, to: oldName, references: 0 };

  for (const other of ast?.services ?? []) {
    if (other.name === name) throw new Error('the module already has a service named ' + name);
  }
  for (const other of [...(ast?.types ?? []), ...(ast?.errors ?? []), ...(ast?.enums ?? [])]) {
    if (other.name === name) throw new Error('the module already declares ' + name);
  }

  const head = source.slice(decl.loc.offset, Math.min(decl.loc.end, decl.loc.offset + 200));
  const parsed = /^type\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(head);
  if (!parsed) throw new Error('cannot find the declaration of ' + oldName);
  const nameAt = decl.loc.offset + parsed[0].length - parsed[1].length;
  const edits = [{ start: nameAt, end: nameAt + oldName.length, text: name }];

  const seen = new Set([nameAt]);
  const refs = [];
  collectNamed(ast, oldName, refs);
  for (const ref of refs) {
    if (seen.has(ref.start)) continue;
    seen.add(ref.start);
    if (source.slice(ref.start, ref.end) !== oldName) continue;
    edits.push({ start: ref.start, end: ref.end, text: name });
  }

  for (const service of ast?.services ?? []) {
    for (const rule of service.rules ?? []) {
      if (!rule.path || !rule.path.startsWith(oldName + '.')) continue;
      const lineNo = (rule.loc?.line ?? 1) - 1;
      const lineStart = source.split('\n').slice(0, lineNo).reduce((sum, line) => sum + line.length + 1, 0);
      const line = source.split('\n')[lineNo] ?? '';
      const at = line.indexOf(oldName + '.');
      if (at === -1) {
        throw new Error('the rule "' + rule.path + '" names this type on line ' + (lineNo + 1) + ' — rename it in your editor');
      }
      const start = lineStart + at;
      if (!seen.has(start)) {
        seen.add(start);
        edits.push({ start, end: start + oldName.length, text: name });
      }
    }
  }

  edits.sort((a, b) => a.start - b.start);
  let text = source;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i];
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { text, changed: true, from: oldName, to: name, references: edits.length - 1 };
}

function collectNamed(node, name, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectNamed(item, name, out);
    return;
  }
  if (node.kind === 'named' && node.name === name && node.loc?.offset != null && node.loc.end != null) {
    out.push({ start: node.loc.offset, end: node.loc.end });
    return;
  }
  for (const value of Object.values(node)) collectNamed(value, name, out);
}
// ------------------------------------------------------------- rule bodies
// An invariant body is an expression and an atomic body is a step list. The
// compiler does not give a *call* expression a range that covers the call — its
// loc stops at the callee — so the body is read off the line instead: keyword,
// name, then everything after the colon (or between the braces) up to the end of
// the line, minus a trailing comment. A rule that spans lines is refused: with no
// reliable end there is nothing honest to splice.
export function ruleBody(source, rule) {
  if (!rule || (rule.kind !== 'invariant' && rule.kind !== 'atomic')) {
    throw new Error('only an invariant or an atomic block has an editable body');
  }
  const lineNo = (rule.loc?.line ?? 1) - 1;
  const lines = source.split('\n');
  const line = lines[lineNo];
  if (line == null) throw new Error('cannot find the line of this rule');
  let lineStart = 0;
  for (let i = 0; i < lineNo; i += 1) lineStart += lines[i].length + 1;
  const indent = /^[ \t]*/.exec(line)[0];
  const rest = line.slice(indent.length);
  const name = rule.name ?? '';
  const nameAt = rule.kind.length + 1;
  if (!rest.startsWith(rule.kind + ' ') || !rest.startsWith(name, nameAt)) {
    throw new Error('cannot find "' + rule.kind + ' ' + name + '" on line ' + (lineNo + 1) + ' — edit it in your editor');
  }
  const head = nameAt + name.length;

  if (rule.kind === 'atomic') {
    const open = rest.indexOf('{', head);
    const close = rest.lastIndexOf('}');
    if (open === -1 || close === -1 || close < open) {
      throw new Error('an atomic block that spans lines is read-only here — edit it in your editor');
    }
    const start = lineStart + indent.length + open + 1;
    const end = lineStart + indent.length + close;
    return { start, end, text: source.slice(start, end).trim() };
  }

  const colon = rest.indexOf(':', head);
  if (colon === -1) throw new Error('this invariant has no ":" — edit it in your editor');
  let start = lineStart + indent.length + colon + 1;
  while (source[start] === ' ' || source[start] === '\t') start += 1;
  let end = lineStart + line.length;
  const comment = line.indexOf('//', start - lineStart);
  if (comment !== -1 && !insideString(line, comment)) end = lineStart + comment;
  while (end > start && /\s/.test(source[end - 1])) end -= 1;
  if (end <= start) throw new Error('this invariant has an empty body — edit it in your editor');
  return { start, end, text: source.slice(start, end) };
}

function insideString(line, at) {
  let quote = null;
  for (let i = 0; i < at; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    }
  }
  return quote !== null;
}

export function applyRuleBodyEdit(source, rule, value) {
  const range = ruleBody(source, rule);
  const text = String(value ?? '').trim();
  if (!text) throw new Error('a body cannot be empty — remove the rule instead');
  if (rule.kind === 'atomic') {
    const steps = text.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    const bad = steps.find((s) => !IDENT.test(s));
    if (bad) throw new Error('"' + bad + '" is not an operation name');
    if (steps.length === 0) throw new Error('an atomic block needs at least one step');
    const joined = steps.join('; ');
    if (joined === range.text) return { text: source, changed: false, before: range.text, after: joined };
    return { text: source.slice(0, range.start) + ' ' + joined + ' ' + source.slice(range.end), changed: true, before: range.text, after: joined };
  }
  if (!looksLikeExpression(text)) throw new Error('an invariant is one expression: once(read, by: id, else: Gone)');
  if (text === range.text) return { text: source, changed: false, before: range.text, after: text };
  return { text: source.slice(0, range.start) + text + source.slice(range.end), changed: true, before: range.text, after: text };
}

// A type definition is a range the compiler already told us: the RHS of
// `type X = …` carries its own Loc. Comments inside it are the one thing a
// whole-range replace would silently drop, so such a type is refused instead of
// being rewritten behind the author's back.
export function applyTypeEdit(source, decl, value) {
  const text = String(value ?? '').trim();
  if (!looksLikeType(text, { multiline: true })) {
    throw new Error('a type must be a type expression: uuid, list<Task>, { id: uuid }');
  }
  const loc = decl?.type?.loc;
  if (!loc || loc.offset == null) throw new Error('this type carries no source offsets — reload the spec');
  const before = source.slice(loc.offset, loc.end);
  if (before.includes('//')) {
    throw new Error('this definition has comments inside it — edit it in your editor, the canvas would drop them');
  }
  if (before === text) return { text: source, changed: false, before, after: text };
  return { text: source.slice(0, loc.offset) + text + source.slice(loc.end), changed: true, before, after: text };
}

export function addRule(source, service, rule) {
  const text = String(rule ?? '').trim();
  if (!text || /[;{}\n]/.test(text)) throw new Error('a rule is one line without braces: unique Task.title');
  if ((service.rules ?? []).some((r) => [r.path, r.name].filter(Boolean).includes(text.split(/\s+/).slice(1).join(' ')))) {
    throw new Error('this service already has that rule');
  }
  const block = findBlock(source, service, 'rules');
  if (!block) throw new Error('this service has no rules block to add to');
  const first = (service.rules ?? [])[0];
  const indent = first ? lineIndent(source, first.loc.offset) : lineIndent(source, block.open) + '  ';
  const lineStart = source.lastIndexOf('\n', block.close) + 1;
  const before = source.slice(0, lineStart);
  const separator = before.endsWith('\n\n') ? '' : '';
  void separator;
  return { text: before + indent + text + '\n' + source.slice(lineStart), added: text };
}

// Deleting is the mirror of adding: remove the rule's own line, including its
// newline, so "add then delete" restores the file byte for byte.
//
// The line is found by identity, not by whole-line equality: an `invariant` reads
// in the canvas as its name ("read.at_most_once") while the source says
// `invariant read.at_most_once: once(read, by: id, else: Gone)`. Matching on the
// keyword plus the name is what makes both shapes deletable, and it still has to
// match exactly one line — two candidates means the wrong line, so we refuse.
function ruleLabel(rule) {
  return rule.path ? (rule.kind ? rule.kind + ' ' : '') + rule.path : (rule.name ?? rule.kind);
}

export function deleteRule(source, service, label) {
  const text = String(label ?? '').trim();
  if (!text) throw new Error('which rule?');
  const block = findBlock(source, service, 'rules');
  if (!block) throw new Error('this service has no rules block');

  const wanted = (service.rules ?? []).filter((r) => ruleLabel(r) === text);
  if (wanted.length === 0) throw new Error('this service has no rule "' + text + '"');
  if (wanted.length > 1) throw new Error('two rules read as "' + text + '" — remove one in your editor');
  const rule = wanted[0];
  const needle = rule.path ?? rule.name ?? rule.kind;

  const lines = [];
  let offset = source.indexOf('\n', block.open) + 1;
  while (offset < block.close) {
    const newline = source.indexOf('\n', offset);
    const end = newline === -1 || newline > block.close ? block.close : newline;
    lines.push({ offset, end, text: source.slice(offset, end) });
    if (end >= block.close) break;
    offset = end + 1;
  }
  const hits = lines.filter((line) => {
    const trimmed = line.text.trim();
    return trimmed.startsWith(rule.kind + ' ') && trimmed.includes(needle);
  });
  if (hits.length === 0) {
    throw new Error('could not find "' + text + '" on one line of rules { } — edit it in your editor');
  }
  if (hits.length > 1) throw new Error('"' + text + '" matches more than one line — edit it in your editor');
  const line = hits[0];
  const cut = source.slice(line.offset, line.end).replace(/\r$/, '');
  const removeEnd = source[line.end] === '\n' ? line.end + 1 : line.end;
  return { text: source.slice(0, line.offset) + source.slice(removeEnd), removed: cut.trim() };
}

// A service name is not local: `call: Reports.prepare` and `effects: ... Reports.send`
// name it from other services, so a rename is one declaration plus every
// qualified reference. Two things are refused rather than guessed at:
//   - a name the module already uses for a type, error or enum, because
//     `Task.title` could then mean a type and a regex cannot tell them apart;
//   - a reference inside a comment or a string, because rewriting it would be a
//     lie about the spec, not a rename.
export function renameService(source, service, newName, ast) {
  const oldName = service.name;
  const name = String(newName ?? '').trim();
  if (!IDENT.test(name)) throw new Error('service name must be an identifier: TaskBoard, Billing');
  if (name === oldName) return { text: source, changed: false, from: oldName, to: oldName, references: 0 };

  for (const other of ast?.services ?? []) {
    if (other.name === name) throw new Error('the module already has a service named ' + name);
  }
  // A service and a type in one module may not share a name: the text would then
  // read `Task.title` in two meanings and no regex could tell them apart.
  if ([...(ast?.types ?? []), ...(ast?.errors ?? []), ...(ast?.enums ?? [])].some((d) => d.name === name)) {
    throw new Error('the module already declares ' + name + ' — pick another name');
  }
  const shadow = [...(ast?.types ?? []), ...(ast?.errors ?? []), ...(ast?.enums ?? [])].find((d) => d.name === oldName);
  if (shadow) {
    const kind = (ast.types ?? []).includes(shadow) ? 'type' : (ast.errors ?? []).includes(shadow) ? 'error' : 'enum';
    throw new Error(oldName + ' is also a declared ' + kind + ' — a rename would touch its references too');
  }

  const head = source.slice(service.loc.offset, Math.min(service.loc.end, service.loc.offset + 200));
  const decl = /(?:external\s+)?service\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(head);
  if (!decl) throw new Error('cannot find the declaration of ' + oldName);
  const nameAt = service.loc.offset + decl.index + decl[0].length - decl[1].length;
  const edits = [{ start: nameAt, end: nameAt + oldName.length, text: name }];

  const quoted = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\// --------------------------------------------------------------- expressions');
  const refRe = new RegExp('(^|[^A-Za-z0-9_.])(' + quoted + ')(?=\\s*\\.)', 'g');
  for (const found of source.matchAll(refRe)) {
    const start = found.index + found[1].length;
    if (start === nameAt) continue;
    const line = source.slice(source.lastIndexOf('\n', start) + 1, source.indexOf('\n', start) === -1 ? source.length : source.indexOf('\n', start));
    if (line.indexOf('//') !== -1 && line.indexOf('//') < start - (source.lastIndexOf('\n', start) + 1)) {
      throw new Error('"' + oldName + '" is used in a comment on line ' + (found.input.slice(0, start).split('\n').length) + ' — rename it in your editor');
    }
    edits.push({ start, end: start + oldName.length, text: name });
  }

  edits.sort((a, b) => a.start - b.start);
  let text = source;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i];
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { text, changed: true, from: oldName, to: name, references: edits.length - 1 };
}

// --------------------------------------------------------------- expressions
// `pre:` and `post:` are the one clause whose value is an expression, not a
// name list. The compiler gives that expression its own range, so the splice is
// as exact as the others: a trailing comment, a multi-line expression and the
// indentation all stay where the author put them.
export const EXPR_FIELDS = ['pre', 'post'];
// Fields that are spliced by the expression range, not by the operation slice.
export const EXPR_ON_ERROR = 'onerror';

export function looksLikeExpression(value) {
  const text = String(value ?? '').trim();
  if (!text || text.length > 400) return false;
  if (/;/.test(text)) return false;
  // A dangling operator would swallow the next clause line into the expression:
  // cheap to refuse here, and the message is better than the parser's.
  if (/[=+\-*/%&|<>!,]$/.test(text)) return false;
  let depth = 0;
  for (const char of text) {
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

// An `on error X: expr` line is the same shape as `post:` with a name in front:
// the expression has its own range, so the splice is the expression and the
// handler is identified by the error it names.
export function applyOnErrorEdit(source, clause, value) {
  if (!clause || clause.kind !== 'onerror') throw new Error('this is not an "on error" clause');
  return applyClauseEdit(source, clause, value);
}

export function applyClauseEdit(source, clause, value) {
  const loc = clause?.expr?.loc;
  if (!loc || loc.offset == null) throw new Error('this clause carries no source range — reload the spec');
  const text = String(value ?? '').trim();
  if (!looksLikeExpression(text)) {
    throw new Error('a clause is one expression: result != null, title != null');
  }
  const before = source.slice(loc.offset, loc.end);
  if (before === text) return { text: source, changed: false, before, after: text };
  return { text: source.slice(0, loc.offset) + text + source.slice(loc.end), changed: true, before, after: text };
}