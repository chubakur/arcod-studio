import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEdit,
  clauseRange,
  spliceModule,
  fieldValue,
  addOperation,
  addRule,
  addService,
  applyClauseEdit,
  applyOnErrorEdit,
  deleteRule,
  renameService,
  ruleBody,
  applyRuleBodyEdit,
  addType,
  addWorkflow,
  renameType,
  applyTypeEdit,
  deleteOperation,
  deleteBlocks,
  examplesCalling,
  renameOperation,
  validateOperation,
} from '../src/edit.mjs';

const OP = [
  '    public op create(body: Body) -> MessageId {',
  '      route: "POST /api/messages"',
  '      effects: store.set, uuid.new',
  '      errors: Invalid',
  '      post: result != null',
  '    }',
].join('\n');

const JOB = ['    job ship() {', '      on: events.orders', '    }'].join('\n');

test('replaces one route and leaves every other line alone', () => {
  const result = applyEdit(OP, 'route', 'POST /v1/messages');
  assert.equal(result.changed, true);
  assert.equal(result.before, '"POST /api/messages"');
  assert.ok(result.text.includes('route: "POST /v1/messages"'));
  assert.ok(result.text.includes('effects: store.set, uuid.new'));
  assert.ok(result.text.includes('post: result != null'));
  assert.equal(result.text.split('\n').length, OP.split('\n').length);
});

test('a trailing comment survives the edit it annotates', () => {
  const op = OP.replace('route: "POST /api/messages"', 'route: "POST /api/messages" // why this path');
  const result = applyEdit(op, 'route', 'PUT /api/messages');
  assert.ok(result.text.includes('route: "PUT /api/messages" // why this path'));
});

test('replaces a whole error list, not just the last name', () => {
  const op = OP.replace('errors: Invalid', 'errors: Invalid, NotFound, Gone');
  const result = applyEdit(op, 'errors', 'Unauthorized, Invalid');
  assert.ok(result.text.includes('errors: Unauthorized, Invalid'));
  assert.ok(!result.text.includes('Gone'));
});

test('effects keep their alias.name shape', () => {
  const result = applyEdit(OP, 'effects', 'store.set, uuid.new, events.publish');
  assert.ok(result.text.includes('effects: store.set, uuid.new, events.publish'));
});

test('unchanged value is reported, not rewritten', () => {
  const result = applyEdit(OP, 'route', 'POST /api/messages');
  assert.equal(result.changed, false);
  assert.equal(result.text, OP);
});

test('bad values are refused before anything is written', () => {
  assert.throws(() => applyEdit(OP, 'route', 'api/messages'), /POST \/v1\/orders/);
  assert.throws(() => applyEdit(OP, 'errors', 'Invalid, '), /comma-separated/);
  assert.throws(() => applyEdit(OP, 'effects', 'store set'), /alias\.name/);
  // `post` is editable now, but it is an expression clause: this path must not
  // pretend the rest of the line is its range.
  assert.throws(() => applyEdit(OP, 'post', 'true'), /use applyClauseEdit/);
});

test('a clause the node does not have is inserted inside its block', () => {
  const result = applyEdit(JOB, 'route', 'GET /x');
  assert.equal(result.changed, true);
  assert.ok(result.text.includes('\n      route: "GET /x"\n'));
  assert.ok(result.text.trimEnd().endsWith('}'));
  assert.ok(result.text.startsWith(JOB.split('\n')[0]));
});

test('a bad value is refused whether or not the clause exists', () => {
  assert.throws(() => applyEdit(JOB, 'route', 'GET x'), /POST \/v1\/orders/);
});

test('an empty value deletes the clause line and nothing beside it', () => {
  const result = applyEdit(OP, 'errors', '');
  assert.equal(result.changed, true);
  assert.ok(!result.text.includes('errors:'));
  assert.ok(result.text.includes('effects: store.set, uuid.new'));
  assert.ok(result.text.includes('post: result != null'));
  assert.equal(result.text.split('\n').length, OP.split('\n').length - 1);
});

test('deleting a clause that does not exist changes nothing', () => {
  const result = applyEdit(JOB, 'errors', '');
  assert.equal(result.changed, false);
  assert.equal(result.text, JOB);
});

test('errors: none survives a round trip', () => {
  const result = applyEdit(OP, 'errors', 'none');
  assert.ok(result.text.includes('errors: none'));
  assert.equal(applyEdit(result.text, 'errors', '').text.includes('errors:'), false);
});

test('clauseRange does not reach into a neighbouring line', () => {
  const range = clauseRange(OP, 'errors');
  const slice = OP.slice(range.start, range.end);
  assert.equal(slice, 'Invalid');
});

test('spliceModule keeps the rest of the file byte-identical', () => {
  const source = 'header\n' + OP + '\ntail\n';
  const offset = source.indexOf(OP);
  const loc = { offset, end: offset + OP.length };
  const result = spliceModule(source, loc, 'EDITED');
  assert.equal(result, 'header\nEDITED\ntail\n');
});

test('spliceModule refuses a range outside the file', () => {
  assert.throws(() => spliceModule('abc', { offset: 0, end: 99 }, 'x'), /outside the file/);
});

test('fieldValue reads the same value the compiler reported', () => {
  assert.equal(fieldValue({ route: 'POST /x' }, 'route'), 'POST /x');
  assert.equal(fieldValue({ errors: ['A', 'B'] }, 'errors'), 'A, B');
  assert.equal(fieldValue({}, 'effects'), '');
});

test('a new operation is inserted at the indent its neighbours use', () => {
  const source = [
    'service S : http {',
    '  contract {',
    '    public op ping() -> string {',
    '      route: "GET /v1/ping"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const service = {
    name: 'S',
    loc: { offset: 0, end: source.length },
    contract: [{ name: 'ping', loc: { line: 3, col: 5, offset: 41, end: 98 } }],
  };
  const result = addOperation(source, service, { name: 'pong', route: 'POST /v1/pong', returns: 'string' });
  assert.ok(result.text.includes('    public op pong() -> string {'));
  assert.ok(result.text.includes('      route: "POST /v1/pong"'));
  // The closing brace of the service stays last.
  assert.equal(result.text.trimEnd().split('\n').pop(), '}');
  assert.ok(result.text.indexOf('pong') < result.text.lastIndexOf('}'));
});

test('deleting an operation removes its lines and the blank line it left', () => {
  const source = [
    'service S : http {',
    '  contract {',
    '    public op ping() -> string {',
    '      route: "GET /v1/ping"',
    '    }',
    '',
    '    public op pong() -> string {',
    '      route: "POST /v1/pong"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const start = source.indexOf('    public op ping');
  const end = source.indexOf('    public op pong');
  const member = { loc: { offset: start, end: end - 1 } };
  const result = deleteOperation(source, member);
  assert.ok(result.text.includes('pong() -> string {'));
  assert.ok(!result.text.includes('GET /v1/ping'));
  assert.ok(result.text.includes('POST /v1/pong'));
});

test('two blocks go in one transaction, cut from the end', () => {
  const source = [
    'service S : http {',
    '  contract {',
    '    public op ping() -> string {',
    '      route: "GET /v1/ping"',
    '    }',
    '  }',
    '',
    '  examples {',
    '    example ping_ok {',
    '      when { let r = ping() }',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const op = { offset: source.indexOf('    public op ping'), end: source.indexOf('    }', source.indexOf('GET /v1/ping')) + 5 };
  const example = { offset: source.indexOf('    example ping_ok'), end: source.indexOf('    }', source.indexOf('let r = ping')) + 5 };
  const result = deleteBlocks(source, [op, example]);
  assert.ok(!result.text.includes('ping() -> string'));
  assert.ok(!result.text.includes('example ping_ok'));
  assert.ok(result.text.includes('examples {'));
  assert.equal(result.removed.length, 2);
});

test('examples that call an operation are found in the tree, not in the text', () => {
  const service = {
    examples: [
      { name: 'calls_it', when: [{ kind: 'let', name: 't', expr: { kind: 'call', callee: { kind: 'ident', name: 'create' } } }] },
      { name: 'other', when: [{ kind: 'let', name: 't', expr: { kind: 'call', callee: { kind: 'ident', name: 'list' } } }] },
      // A local with the same name is not a reference to the operation.
      { name: 'shadowed', when: [{ kind: 'let', name: 'create', expr: { kind: 'literal', value: 1 } }] },
    ],
  };
  assert.deepEqual(examplesCalling(service, 'create').map((e) => e.name), ['calls_it']);
});

test('operation input is validated before the file is touched', () => {
  assert.throws(() => validateOperation({ name: '1bad', route: 'POST /x' }), /identifier/);
  assert.throws(() => validateOperation({ name: 'ok', route: 'x' }), /route must look like/);
  assert.throws(() => validateOperation({ name: 'ok', route: 'POST /x', returns: '{ a: string }' }), /type name/);
  assert.deepEqual(validateOperation({ name: 'ok', route: 'POST /x' }), { name: 'ok', route: 'POST /x', returns: 'string' });
});

test('a duplicate operation name is refused', () => {
  const source = 'service S {\n  contract {\n  }\n}\n';
  const service = {
    name: 'S',
    loc: { offset: 0, end: source.length },
    contract: [{ name: 'ping', loc: { line: 2, col: 3, offset: 20, end: 30 } }],
  };
  assert.throws(
    () => addOperation(source, service, { name: 'ping', route: 'GET /x' }),
    /already has an operation named ping/,
  );
});

// ------------------------------------------------------------------ returns
test('returns is spliced after the arrow, not reprinted', () => {
  const result = applyEdit(OP, 'returns', 'Envelope');
  assert.equal(result.before, 'MessageId');
  assert.equal(result.after, 'Envelope');
  assert.ok(result.text.includes('public op create(body: Body) -> Envelope {'));
  assert.ok(result.text.includes('route: "POST /api/messages"'));
});

test('a record return type is replaced whole, body untouched', () => {
  const op = [
    '    public op list() -> { items: list<Task>, next: string? } {',
    '      route: "GET /x"',
    '    }',
  ].join('\n');
  const result = applyEdit(op, 'returns', 'list<Task>');
  assert.equal(result.before, '{ items: list<Task>, next: string? }');
  assert.ok(result.text.includes('public op list() -> list<Task> {'));
  assert.ok(result.text.includes('route: "GET /x"'));
});

test('an optional return type keeps its marker editable', () => {
  const result = applyEdit(OP, 'returns', 'MessageId?');
  assert.ok(result.text.includes('-> MessageId? {'));
});

test('a malformed return type is refused before the file is touched', () => {
  assert.throws(() => applyEdit(OP, 'returns', 'Map{'), /returns must be a type/);
  assert.throws(() => applyEdit(OP, 'returns', 'a\nb'), /returns must be a type/);
});

// ------------------------------------------------------------------- rename
const SERVICE = {
  name: 'Board',
  contract: [
    { name: 'create', loc: { offset: 100, end: 260 } },
    { name: 'list', loc: { offset: 300, end: 400 } },
  ],
  loc: { offset: 80, end: 900 },
};

function renameFixture() {
  const head = 'service Board : http {\n  contract {\n';
  const op = '    public op create() -> string {\n      route: "POST /v1/b"\n    }\n';
  const rest = [
    '  }',
    '  saga flow {',
    '    step one { call: create }',
    '    step two { call: Board.list compensate: create }',
    '  }',
    '  examples {',
    '    example makes {',
    '      when {',
    '        let id = create()',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const text = head + op + rest;
  const offset = head.length;
  return {
    text,
    service: {
      name: 'Board',
      contract: [
        { name: 'create', loc: { offset, end: offset + op.length } },
        { name: 'list', loc: { offset, end: offset + op.length } },
      ],
      loc: { offset: 0, end: text.length },
    },
  };
}

test('renaming rewrites the declaration and every reference', () => {
  const { text, service } = renameFixture();
  const result = renameOperation(text, service, service.contract[0], 'createNew');
  assert.ok(result.text.includes('public op createNew() -> string {'));
  assert.ok(result.text.includes('step one { call: createNew }'));
  assert.ok(result.text.includes('compensate: createNew'));
  assert.ok(result.text.includes('call: Board.list'));
  assert.ok(result.text.includes('let id = createNew()'));
  assert.ok(!/\bcreate\b(?!New)/.test(result.text.replace(/createNew/g, 'X')));
});

test('a rename onto a taken name is refused', () => {
  const { text, service } = renameFixture();
  assert.throws(() => renameOperation(text, service, service.contract[0], 'list'), /already has an operation named list/);
  assert.throws(() => renameOperation(text, service, service.contract[0], '1bad'), /identifier/);
});

// -------------------------------------------------------------- new service
test('a new service lands after the last one, not after the environments', () => {
  const source = 'service A : http {\n  contract {\n  }\n}\n\nenvironment dev {\n}\n';
  const ast = { services: [{ name: 'A', loc: { offset: 0, end: source.indexOf('}\n') + 1 } }] };
  const result = addService(source, ast, { name: 'Billing' });
  assert.ok(result.text.includes('service Billing : http {'));
  assert.ok(result.text.includes('public op ping() -> string {'));
  assert.ok(result.text.indexOf('service Billing') < result.text.indexOf('environment dev'));
  assert.equal(result.added, 'svc:Billing');
});

test('a new service is refused when the name is taken or malformed', () => {
  const source = 'service A : http {\n}\n';
  const ast = { services: [{ name: 'A', loc: { offset: 0, end: 18 } }] };
  assert.throws(() => addService(source, ast, { name: 'A' }), /already has a service named A/);
  assert.throws(() => addService(source, ast, { name: 'billing' }), /upper-case/);
  assert.throws(() => addService(source, ast, { name: 'B', route: 'x' }), /route must look like/);
});

// ------------------------------------------------------------------- types
test('a type definition is replaced by its own range', () => {
  const source = 'type TaskId = uuid\ntype Task = {\n  id: TaskId\n}\n';
  const at = source.indexOf('uuid');
  const decl = { name: 'TaskId', type: { loc: { offset: at, end: at + 4 } } };
  const result = applyTypeEdit(source, decl, 'string');
  assert.equal(result.before, 'uuid');
  assert.equal(result.text, 'type TaskId = string\ntype Task = {\n  id: TaskId\n}\n');
});

test('a record definition can be rewritten, newlines and all', () => {
  const source = 'type T = {\n  a: int\n}\n';
  const at = source.indexOf('{');
  const decl = { name: 'T', type: { loc: { offset: at, end: source.lastIndexOf('}') + 1 } } };
  const result = applyTypeEdit(source, decl, '{\n  a: int,\n  b: string\n}');
  assert.equal(result.changed, true);
  assert.ok(result.text.includes('b: string'));
});

test('a definition with comments is refused, not silently flattened', () => {
  const source = 'type T = {\n  // why\n  a: int\n}\n';
  const at = source.indexOf('{');
  const decl = { name: 'T', type: { loc: { offset: at, end: source.lastIndexOf('}') + 1 } } };
  assert.throws(() => applyTypeEdit(source, decl, 'int'), /comments inside/);
});

test('a type edit is validated and a no-op is reported', () => {
  const source = 'type T = uuid\n';
  const at = source.indexOf('uuid');
  const decl = { name: 'T', type: { loc: { offset: at, end: at + 4 } } };
  assert.throws(() => applyTypeEdit(source, decl, 'uuid{'), /must be a type/);
  assert.equal(applyTypeEdit(source, decl, 'uuid').changed, false);
});

// ------------------------------------------------------------------- rules
function ruleFixture() {
  const text = 'service S : http {\n  rules {\n    unique A.b\n  }\n}\n';
  return {
    text,
    service: {
      name: 'S',
      loc: { offset: 0, end: text.length },
      rules: [{ kind: 'unique', path: 'A.b', loc: { line: 3, offset: text.indexOf('A.b'), end: text.indexOf('A.b') + 3 } }],
    },
  };
}

test('a rule is appended inside the block at its neighbour indent', () => {
  const { text, service } = ruleFixture();
  const result = addRule(text, service, 'unique A.c');
  assert.ok(result.text.includes('    unique A.b\n    unique A.c\n  }'));
  assert.equal(result.added, 'unique A.c');
});

test('a rule that is already there, or is malformed, is refused', () => {
  const { text, service } = ruleFixture();
  assert.throws(() => addRule(text, service, 'unique A.b'), /already has that rule/);
  assert.throws(() => addRule(text, service, 'unique { A.b }'), /one line without braces/);
  assert.throws(
    () => addRule(text, { name: 'X', loc: { offset: 0, end: 10 }, rules: [] }, 'unique A.b'),
    /no rules block/,
  );
});

// -------------------------------------------------------------- expressions
test('a pre/post expression is replaced by its own range', () => {
  const source = 'op a() -> int {\n  pre: x != null // why\n}\n';
  const at = source.indexOf('x != null');
  const clause = { kind: 'pre', expr: { loc: { offset: at, end: at + 9 } } };
  const result = applyClauseEdit(source, clause, 'x > 0');
  assert.equal(result.before, 'x != null');
  assert.equal(result.text, 'op a() -> int {\n  pre: x > 0 // why\n}\n');
});

test('a multi-line expression is replaced whole', () => {
  const source = 'op a() -> int {\n  post: a &&\n    b\n}\n';
  const at = source.indexOf('a &&');
  const clause = { kind: 'post', expr: { loc: { offset: at, end: at + 10 } } };
  const result = applyClauseEdit(source, clause, 'a && b');
  assert.ok(result.text.includes('post: a && b\n}'));
});

test('a dangling operator is refused instead of eating the next line', () => {
  const source = 'op a() -> int {\n  pre: x != null\n}\n';
  const at = source.indexOf('x != null');
  const clause = { kind: 'pre', expr: { loc: { offset: at, end: at + 9 } } };
  assert.throws(() => applyClauseEdit(source, clause, 'result != '), /one expression/);
  assert.throws(() => applyClauseEdit(source, clause, 'a(b'), /one expression/);
  assert.throws(() => applyClauseEdit(source, clause, ''), /one expression/);
});

test('editing an expression is no-op when the text is the same', () => {
  const source = 'op a() -> int {\n  pre: x != null\n}\n';
  const at = source.indexOf('x != null');
  const clause = { kind: 'pre', expr: { loc: { offset: at, end: at + 9 } } };
  assert.equal(applyClauseEdit(source, clause, 'x != null').changed, false);
});

test('applyEdit refuses an expression clause: the range would be wrong', () => {
  assert.throws(() => applyEdit('  pre: x != null\n', 'pre', 'y'), /use applyClauseEdit/);
});

// ------------------------------------------------------------------- rules
const RULE_SOURCE = [
  'service Board {',
  '  model {',
  '    type Task = { id: TaskId, title: string }',
  '  }',
  '',
  '  rules {',
  '    // two open tasks may not share a title',
  '    unique Task.title',
  '  }',
  '}',
  '',
].join('\n');

const ruleService = (source) => ({
  name: 'Board',
  loc: { offset: 0, end: source.length },
  rules: [{ kind: 'unique', path: 'Task.title', fields: ['title'], loc: { offset: source.indexOf('title'), end: source.indexOf('title') + 5 } }],
});

test('deleting a rule removes its line and its newline', () => {
  const result = deleteRule(RULE_SOURCE, ruleService(RULE_SOURCE), 'unique Task.title');
  assert.equal(result.removed, 'unique Task.title');
  assert.ok(!result.text.includes('unique Task.title'));
  // the comment above it is prose, not ours to delete
  assert.ok(result.text.includes('// two open tasks may not share a title'));
  assert.equal(result.text.split('\n').length, RULE_SOURCE.split('\n').length - 1);
});

test('an invariant is found by its name, not by whole-line equality', () => {
  const source = [
    'service Once {',
    '  rules {',
    '    invariant read.at_most_once: once(read, by: id, else: Gone)',
    '    atomic read { get; del }',
    '  }',
    '}',
    '',
  ].join('\n');
  const service = {
    name: 'Once',
    loc: { offset: 0, end: source.length },
    rules: [
      { kind: 'invariant', name: 'read.at_most_once', expr: {} },
      { kind: 'atomic', name: 'read', steps: [] },
    ],
  };
  const result = deleteRule(source, service, 'read.at_most_once');
  assert.equal(result.removed, 'invariant read.at_most_once: once(read, by: id, else: Gone)');
  assert.ok(result.text.includes('atomic read { get; del }'));
});

test('deleting a rule the service does not have is refused', () => {
  assert.throws(
    () => deleteRule(RULE_SOURCE, ruleService(RULE_SOURCE), 'unique Task.priority'),
    /has no rule/,
  );
});

test('an ambiguous rule is refused instead of removing the wrong line', () => {
  const source = [
    'service Board {',
    '  rules {',
    '    index Task.dueAt',
    '    index Task.dueAtX',
    '  }',
    '}',
    '',
  ].join('\n');
  const service = {
    name: 'Board',
    loc: { offset: 0, end: source.length },
    rules: [{ kind: 'index', path: 'Task.dueAt' }],
  };
  assert.throws(() => deleteRule(source, service, 'index Task.dueAt'), /more than one line/);
});

// ------------------------------------------------------------- on error
const ON_ERROR_SOURCE = 'op a() -> int {\n  on error Invalid: title != null // keep me\n}\n';
const onErrorClause = () => {
  const at = ON_ERROR_SOURCE.indexOf('title != null');
  return { kind: 'onerror', error: 'Invalid', expr: { kind: 'binary', loc: { offset: at, end: at + 'title != null'.length } } };
};

test('an on error expression is replaced by its own range', () => {
  const result = applyOnErrorEdit(ON_ERROR_SOURCE, onErrorClause(), 'title != null && n > 0');
  assert.equal(result.before, 'title != null');
  assert.equal(result.text, 'op a() -> int {\n  on error Invalid: title != null && n > 0 // keep me\n}\n');
});

test('an on error handler is not a pre or post clause', () => {
  assert.throws(() => applyOnErrorEdit(ON_ERROR_SOURCE, { kind: 'post', expr: onErrorClause().expr }, 'x'), /on error/);
  assert.throws(() => applyOnErrorEdit(ON_ERROR_SOURCE, null, 'x'), /on error/);
});

test('a broken handler expression is refused before anything is written', () => {
  assert.throws(() => applyOnErrorEdit(ON_ERROR_SOURCE, onErrorClause(), 'title !='), /one expression/);
});

// ------------------------------------------------------------ service rename
const RENAME_SOURCE = [
  'service Reports : http {',
  '  public op prepare() -> int {',
  '    route: "POST /reports"',
  '  }',
  '}',
  '',
  'service Nightly : job {',
  '  step prepare() -> int {',
  '    call: Reports.prepare',
  '  }',
  '}',
  '',
].join('\n');

const serviceRenameFixture = (source) => {
  const at = source.indexOf('service Reports');
  return {
    source,
    ast: {
      services: [{ name: 'Reports', loc: { offset: at, end: source.indexOf('service Nightly') - 2 } }, { name: 'Nightly' }],
      types: [],
      errors: [],
      enums: [],
    },
  };
};

test('renaming a service rewrites the declaration and its callers', () => {
  const { source, ast } = serviceRenameFixture(RENAME_SOURCE);
  const result = renameService(source, ast.services[0], 'Digests', ast);
  assert.equal(result.references, 1);
  assert.ok(result.text.includes('service Digests : http {'));
  assert.ok(result.text.includes('call: Digests.prepare'));
  assert.ok(!/\bReports\b/.test(result.text));
});

test('renaming to the same name changes nothing', () => {
  const { source, ast } = serviceRenameFixture(RENAME_SOURCE);
  const result = renameService(source, ast.services[0], 'Reports', ast);
  assert.equal(result.changed, false);
  assert.equal(result.text, source);
});

test('a name the module already uses is refused', () => {
  const { source, ast } = serviceRenameFixture(RENAME_SOURCE);
  assert.throws(() => renameService(source, ast.services[0], 'Nightly', ast), /already has a service/);
});

test('a service that shares a name with a type is not renamed by regex', () => {
  const { source, ast } = serviceRenameFixture(RENAME_SOURCE);
  const types = [{ name: 'Reports' }];
  assert.throws(() => renameService(source, ast.services[0], 'Digests', { ...ast, types }), /also a declared type/);
});

test('a reference inside a comment is refused, not rewritten', () => {
  const source = RENAME_SOURCE.replace('    call: Reports.prepare', '    // was Reports.prepare once\n    call: Reports.prepare');
  const { ast } = serviceRenameFixture(RENAME_SOURCE);
  const fixture = { ...ast, services: [{ name: 'Reports', loc: { offset: source.indexOf('service Reports'), end: source.indexOf('service Nightly') - 2 } }, { name: 'Nightly' }] };
  assert.throws(() => renameService(source, fixture.services[0], 'Digests', fixture), /used in a comment/);
});

test('a bad service name is refused before anything is spliced', () => {
  const { source, ast } = serviceRenameFixture(RENAME_SOURCE);
  assert.throws(() => renameService(source, ast.services[0], '2x', ast), /identifier/);
});

// -------------------------------------------------------------- rule bodies
const RULE_BODY_SOURCE = [
  'service Once : http {',
  '  rules {',
  '    invariant read.once: once(read, by: id, else: Gone)',
  '    atomic read { get; del }',
  '  }',
  '}',
  '',
].join('\n');

const bodyFixture = () => ({
  invariant: { kind: 'invariant', name: 'read.once', expr: { kind: 'call' }, loc: { line: 3 } },
  atomic: { kind: 'atomic', name: 'read', steps: ['get', 'del'], loc: { line: 4 } },
});

test('an invariant body is read off the line, names and all', () => {
  // exprText drops "by:" and "else:"; the canvas must not, or an edit would
  // rewrite the spec behind the author's back.
  assert.equal(ruleBody(RULE_BODY_SOURCE, bodyFixture().invariant).text, 'once(read, by: id, else: Gone)');
});

test('an atomic body is the list between the braces', () => {
  assert.equal(ruleBody(RULE_BODY_SOURCE, bodyFixture().atomic).text, 'get; del');
});

test('an invariant body is replaced in place, its comment kept', () => {
  const source = RULE_BODY_SOURCE.replace('else: Gone)', 'else: Gone) // keep me');
  const result = applyRuleBodyEdit(source, bodyFixture().invariant, 'once(read, by: id, else: Gone) && read != null');
  assert.equal(result.changed, true);
  assert.equal(
    result.text.split('\n')[2],
    '    invariant read.once: once(read, by: id, else: Gone) && read != null // keep me',
  );
});

test('atomic steps are normalised, checked and refused when nonsense', () => {
  const result = applyRuleBodyEdit(RULE_BODY_SOURCE, bodyFixture().atomic, 'del, get');
  assert.equal(result.text.split('\n')[3], '    atomic read { del; get }');
  assert.throws(() => applyRuleBodyEdit(RULE_BODY_SOURCE, bodyFixture().atomic, 'get; 2x'), /not an operation name/);
  assert.throws(() => applyRuleBodyEdit(RULE_BODY_SOURCE, bodyFixture().atomic, '  '), /cannot be empty/);
});

test('an edit that changes nothing is reported as unchanged', () => {
  assert.equal(applyRuleBodyEdit(RULE_BODY_SOURCE, bodyFixture().atomic, 'get; del').changed, false);
});

test('a rule that spans lines is refused instead of half-spliced', () => {
  const source = [
    'service Once : http {',
    '  rules {',
    '    atomic read {',
    '      get',
    '      del',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  assert.throws(() => ruleBody(source, { kind: 'atomic', name: 'read', steps: [], loc: { line: 3 } }), /spans lines/);
});

// --------------------------------------------------------------- type rename
const TYPE_SOURCE = [
  'type TaskId = uuid',
  'type Task = { id: TaskId, title: string }',
  '',
  'service Board : http {',
  '  rules {',
  '    unique Task.title',
  '  }',
  '',
  '  public op create(t: Task) -> Task {',
  '    route: "POST /v1/tasks"',
  '  }',
  '}',
  '',
].join('\n');

// Reference nodes are found by their own text, not by counting occurrences:
// the fixture must stay right when a comment elsewhere changes the offsets.
const typeRefAt = (source, marker, name, offsetInMarker = 0) => {
  const at = source.indexOf(marker);
  if (at === -1) throw new Error('fixture is out of sync: ' + marker);
  const start = at + offsetInMarker;
  return { kind: 'named', name, args: [], loc: { offset: start, end: start + name.length } };
};

const typeAst = (source) => {
  const declStart = source.indexOf('type Task =');
  return {
    types: [
      { kind: 'type', name: 'TaskId', type: null, loc: { offset: source.indexOf('type TaskId'), end: source.indexOf('type Task =') - 1 } },
      {
        kind: 'type',
        name: 'Task',
        // `TaskId` inside the record and `Task` after the brace
        type: { kind: 'record', fields: [{ name: 'id', type: typeRefAt(source, 'id: TaskId,', 'TaskId', 4) }] },
        loc: { offset: declStart, end: source.indexOf('service Board') - 2 },
      },
    ],
    services: [
      {
        name: 'Board',
        rules: [
          {
            kind: 'unique',
            path: 'Task.title',
            loc: { line: source.split('\n').findIndex((line) => line.includes('unique Task.title')) + 1 },
          },
        ],
        contract: [
          {
            name: 'create',
            params: [{ name: 't', type: typeRefAt(source, 'create(t: Task)', 'Task', 10) }],
            returns: typeRefAt(source, ') -> Task {', 'Task', 5),
            clauses: [],
          },
        ],
      },
    ],
    errors: [],
    enums: [],
  };
};

test('renaming a type rewrites the declaration, its references and rule paths', () => {
  const result = renameType(TYPE_SOURCE, typeAst(TYPE_SOURCE).types[1], 'Ticket', typeAst(TYPE_SOURCE));
  assert.ok(result.text.includes('type Ticket = {'));
  assert.ok(result.text.includes('create(t: Ticket) -> Ticket {'));
  assert.ok(result.text.includes('unique Ticket.title'));
  assert.ok(!/\bTask\b/.test(result.text));
});

test('a type rename onto a declared name is refused', () => {
  const ast = typeAst(TYPE_SOURCE);
  assert.throws(() => renameType(TYPE_SOURCE, ast.types[1], 'TaskId', ast), /already declares/);
  assert.throws(() => renameType(TYPE_SOURCE, ast.types[1], 'Board', ast), /already has a service/);
});

test('a comment that mentions the type is not a reference', () => {
  const source = TYPE_SOURCE.replace('type Task = {', '// Task is the human key\ntype Task = {');
  const result = renameType(source, typeAst(source).types[1], 'Ticket', typeAst(source));
  assert.ok(result.text.includes('// Task is the human key'));
  assert.ok(result.text.includes('type Ticket = {'));
});

// ------------------------------------------------------- types and workflows
const DECL_SOURCE = [
  'module m @0.1.0 {',
  '}',
  '',
  'type A = uuid',
  'type B = { id: A }',
  '',
  'error NotFound',
  '',
  'service S : http {',
  '  contract {',
  '    public op ping() -> A {',
  '      route: "GET /ping"',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const declAst = () => ({
  types: [
    { name: 'A', loc: { offset: DECL_SOURCE.indexOf('type A'), end: DECL_SOURCE.indexOf('type A') + 'type A = uuid'.length } },
    { name: 'B', loc: { offset: DECL_SOURCE.indexOf('type B'), end: DECL_SOURCE.indexOf('type B') + 'type B = { id: A }'.length } },
  ],
  errors: [{ name: 'NotFound' }],
  enums: [],
  services: [{ name: 'S' }],
  workflows: [],
});

test('a new type lands after the last type, not at the end of the file', () => {
  const result = addType(DECL_SOURCE, declAst(), 'C', 'int');
  const lines = result.text.split('\n');
  assert.equal(lines.indexOf('type C = int'), lines.indexOf('type B = { id: A }') + 1);
  assert.ok(result.text.indexOf('service S') > result.text.indexOf('type C = int'));
});

test('a type the module already declares is refused', () => {
  assert.throws(() => addType(DECL_SOURCE, declAst(), 'A', 'int'), /already declares A/);
  assert.throws(() => addType(DECL_SOURCE, declAst(), 'S', 'int'), /already declares S/);
});

test('a type definition is checked before it is written', () => {
  assert.throws(() => addType(DECL_SOURCE, declAst(), 'C', '!!!'), /type expression/);
  assert.throws(() => addType(DECL_SOURCE, declAst(), '2x', 'int'), /identifier/);
});

test('a workflow with a five-field cron is appended', () => {
  const result = addWorkflow(DECL_SOURCE, declAst(), 'Nightly', '0 3 * * *');
  assert.ok(result.text.includes('workflow Nightly {'));
  assert.ok(result.text.includes('trigger cron("0 3 * * *")'));
  assert.ok(result.text.trimEnd().endsWith('}'));
});

test('a cron that is not five fields is refused', () => {
  assert.throws(() => addWorkflow(DECL_SOURCE, declAst(), 'Nightly', 'every hour'), /five fields/);
  assert.throws(() => addWorkflow(DECL_SOURCE, declAst(), 'Nightly', ''), /five fields/);
});
