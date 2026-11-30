import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdit, clauseRange, spliceModule, fieldValue, addOperation, deleteOperation, validateOperation } from '../src/edit.mjs';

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
  assert.throws(() => applyEdit(OP, 'post', 'true'), /not editable/);
});

test('a clause the node does not have cannot be invented', () => {
  assert.throws(() => applyEdit(JOB, 'route', 'GET /x'), /no "route" clause/);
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
