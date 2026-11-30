// Loc-anchored edits. The inspector never reprints the module: it replaces the
// exact range of one clause and leaves every other byte — comments, alignment,
// the line you were reading — untouched. `arcod check` is the gate: an edit
// that does not compile is reverted before it reaches disk.

const NAME_LIST = /^[A-Za-z_][A-Za-z0-9_]*(\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*$/;
const EFFECT_LIST = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*(\s*,\s*[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*)*$/;
const ROUTE = /^[A-Z][A-Z]*\s+\/\S*$/;

export const EDITABLE = ['route', 'errors', 'effects'];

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
      if (!EFFECT_LIST.test(value)) throw new Error('effects are alias.name, comma-separated: store.insert, uuid.new');
      return value;
    },
    format(value) {
      return value;
    },
  },
};

export function isEditable(field) {
  return Object.prototype.hasOwnProperty.call(FIELD, field);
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

export function applyEdit(opText, field, value) {
  const spec = FIELD[field];
  if (!spec) throw new Error('field "' + field + '" is not editable');
  const trimmed = String(value ?? '').trim();
  spec.validate(trimmed);
  const range = clauseRange(opText, field);
  if (!range) throw new Error('this node has no "' + field + '" clause to edit');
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
  if (field === 'route') return details.route ?? '';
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

export function deleteOperation(source, member) {
  if (!member?.loc || member.loc.offset == null) throw new Error('the operation carries no source offsets');
  let start = source.lastIndexOf('\n', member.loc.offset) + 1;
  let end = source.indexOf('\n', member.loc.end);
  end = end === -1 ? source.length : end + 1;

  // Remove the blank line that separated the block from its neighbour — one of
  // them, never both: the gap above the next operation belongs to the file.
  // Taking the right side when there is one, the left otherwise, is what makes
  // add-then-delete restore the file byte for byte.
  const blankBefore = start >= 2 && source[start - 1] === '\n' && source[start - 2] === '\n';
  const blankAfter = source[end] === '\n';
  if (blankAfter && !blankBefore) end += 1;
  else if (blankBefore && !blankAfter) start -= 1;

  if (start < 0 || end <= start) throw new Error('cannot locate the operation text');
  return { text: source.slice(0, start) + source.slice(end), removed: source.slice(start, end) };
}
