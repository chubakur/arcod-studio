import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../web/vendor/arcod/parser.js';
import { buildGraph } from '../src/graph.mjs';
import {
  addExample,
  deleteExample,
  exampleNameRange,
  renameExample,
  setExampleThen,
  thenBody,
} from '../src/edit.mjs';

const SOURCE = [
  'module shop @0.1.0 {}',
  '',
  'type Order = { title: string }',
  '',
  'service Board : http {',
  '  contract {',
  '    public op create(title: string, priority: int) -> string {',
  '      route: "POST /v1/tasks"',
  '    }',
  '',
  '    public op list() -> string {',
  '      route: "GET /v1/tasks"',
  '    }',
  '',
  '    public op archive(order: Order) -> string {',
  '      route: "POST /v1/tasks/archive"',
  '    }',
  '  }',
  '',
  '  examples {',
  '',
  '    example make {',
  '      when {',
  '        let t = create("x", 1)',
  '      }',
  '      then {',
  '        t == "x"',
  '      }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const ast = () => parse(SOURCE, 'main.arc');
const service = (a = ast()) => a.services[0];
const example = (name, a = ast()) => service(a).examples.find((e) => e.name === name);

test('an example is on the canvas, wired to the operations it calls', () => {
  const graph = buildGraph(ast(), { source: SOURCE, types: true });
  const node = graph.nodes.find((n) => n.id === 'example:Board.make');
  assert.ok(node, 'example:Board.make is a node');
  assert.equal(node.kind, 'example');
  assert.equal(node.group, 'svc:Board');
  assert.deepEqual(node.details.calls, ['create']);
  assert.equal(node.details.then, 't == "x"');
  const wires = graph.edges.filter((edge) => edge.from === 'example:Board.make');
  assert.deepEqual(wires.map((edge) => edge.to), ['op:Board.create']);
  assert.equal(wires[0].kind, 'example');
});

test('the assertion is read from the block, not from a truncated expression loc', () => {
  // Measured: the compiler loc for a binary expression stops at the first
  // primary — \`page.items[0].id == task.id\` comes back as \`page\`.
  const source = SOURCE.replace('t == "x"', 'page.items[0].id == t');
  const parsed = parse(source, 'main.arc');
  const found = parsed.services[0].examples[0];
  assert.equal(thenBody(source, found).text, 'page.items[0].id == t');
  // The canvas shows the same text it would edit, not the truncated loc.
  const graph = buildGraph(parsed, { source, types: true });
  assert.equal(graph.nodes.find((n) => n.id === 'example:Board.make').details.then, 'page.items[0].id == t');
});

test('the example name is its own range, so a rename touches one token', () => {
  const found = example('make');
  const range = exampleNameRange(SOURCE, found);
  assert.equal(SOURCE.slice(range.offset, range.end), 'make');
  const renamed = renameExample(SOURCE, found, 'make_once');
  assert.ok(renamed.changed);
  assert.equal(renamed.text, SOURCE.replace('example make {', 'example make_once {'));
});

test('a new assertion replaces the old one and nothing else', () => {
  const found = example('make');
  const edited = setExampleThen(SOURCE, found, 't == "y"');
  assert.ok(edited.changed);
  assert.equal(edited.before, 't == "x"');
  assert.equal(edited.text, SOURCE.replace('t == "x"', 't == "y"'));
});

test('add then delete restores the file byte for byte', () => {
  const added = addExample(SOURCE, service(), { name: 'lists_from_empty', op: 'list' });
  assert.equal(added.added, 'example:Board.lists_from_empty');
  assert.ok(added.text.includes('example lists_from_empty {'));
  assert.ok(added.text.includes('let result = list()'));
  assert.ok(added.text.includes('        let result = list()'), 'indented like its sibling');
  const parsed = parse(added.text, 'main.arc');
  const fresh = parsed.services[0].examples.find((e) => e.name === 'lists_from_empty');
  const removed = deleteExample(added.text, fresh);
  assert.equal(removed.text, SOURCE);
});

test('an example the service did not have gets an examples block', () => {
  const without = SOURCE.replace(/  examples \{[\s\S]*?\n  \}\n/, '');
  const parsed = parse(without, 'main.arc');
  const added = addExample(without, parsed.services[0], { name: 'first' });
  assert.ok(added.text.includes('  examples {\n    example first {'));
  assert.ok(parse(added.text, 'main.arc').services[0].examples.length === 1);
});

test('a value the canvas cannot invent is refused, not guessed', () => {
  assert.throws(
    () => addExample(SOURCE, service(), { name: 'archives', op: 'archive' }),
    /will not invent a value for order: Order/,
  );
});

test('an empty example has no call and still parses', () => {
  const added = addExample(SOURCE, service(), { name: 'pending' });
  assert.ok(!added.text.includes('let result'));
  const parsed = parse(added.text, 'main.arc');
  const fresh = parsed.services[0].examples.find((e) => e.name === 'pending');
  assert.equal(fresh.then.length, 1);
});

test('the same name twice is refused', () => {
  assert.throws(() => addExample(SOURCE, service(), { name: 'make' }), /already has an example named make/);
});
