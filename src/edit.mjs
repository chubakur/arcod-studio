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
