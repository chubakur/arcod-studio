import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdit, clauseRange, spliceModule, fieldValue } from '../src/edit.mjs';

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
