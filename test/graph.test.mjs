import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph, attachDiagnostics, neighbourhood } from '../src/graph.mjs';

const loc = (line, endLine = line) => ({ line, col: 1, endLine, endCol: 2, offset: 0, end: 0 });

function fixture() {
  return {
    kind: 'module',
    name: 'shop',
    version: '0.1.0',
    meta: {},
    file: 'shop/main.arc',
    uses: [],
    types: [{ kind: 'type', name: 'Order', type: { kind: 'record', fields: [], loc: loc(5) }, loc: loc(5) }],
    errors: [],
    enums: [],
    workflows: [],
    environments: [
      {
        kind: 'environment',
        name: 'dev',
        binds: [{ kind: 'bind', alias: 'store', provider: 'redis', args: {}, guarantees: [], loc: loc(40) }],
        deploy: null,
        loc: loc(39),
      },
    ],
    uis: [],
    services: [
      {
        kind: 'service',
        name: 'Shop',
        impl: 'http',
        external: false,
        meta: {},
        uses: [{ kind: 'uses', alias: 'store', capability: 'kv', params: {}, loc: loc(10) }],
        rules: [],
        effects: { allow: ['store.insert'] },
        contract: [
          {
            kind: 'op',
            name: 'place',
            isPublic: true,
            auth: false,
            params: [{ name: 'order', type: { kind: 'named', name: 'Order', args: [], loc: loc(12) }, loc: loc(12) }],
            returns: { kind: 'named', name: 'uuid', args: [], loc: loc(12) },
            clauses: [
              { kind: 'route', value: 'POST /orders', loc: loc(13) },
              { kind: 'effects', names: ['store.insert'], loc: loc(14) },
            ],
            loc: loc(12, 15),
          },
          {
            kind: 'op',
            name: 'cancel',
            isPublic: true,
            auth: false,
            params: [],
            returns: null,
            clauses: [],
            loc: loc(16, 17),
          },
          {
            kind: 'job',
            name: 'ship',
            isPublic: false,
            auth: false,
            params: [],
            returns: null,
            clauses: [
              { kind: 'on', value: 'events.orders', loc: loc(19) },
              { kind: 'saga', value: 'shipping', loc: loc(20) },
            ],
            loc: loc(18, 21),
          },
        ],
        sagas: [
          {
            kind: 'saga',
            name: 'shipping',
            steps: [
              { kind: 'step', name: 'reserve', call: 'place', compensate: 'cancel', retry: null, loc: loc(24) },
            ],
            loc: loc(23, 25),
          },
        ],
      },
    ],
  };
}

test('projects a service contract into nodes', () => {
  const graph = buildGraph(fixture());
  const ids = new Set(graph.nodes.map((n) => n.id));
  for (const id of [
    'svc:Shop',
    'op:Shop.place',
    'op:Shop.cancel',
    'job:Shop.ship',
    'saga:Shop.shipping',
    'step:Shop.shipping.reserve',
    'cap:kv',
    'prov:dev:redis',
    'type:Order',
  ]) {
    assert.ok(ids.has(id), 'missing node ' + id);
  }
});

test('alias a service declares becomes a uses edge, the env bind closes it', () => {
  const graph = buildGraph(fixture());
  const uses = graph.edges.find((e) => e.kind === 'uses');
  assert.equal(uses.from, 'svc:Shop');
  assert.equal(uses.to, 'cap:kv');
  assert.equal(uses.label, 'store');

  const bind = graph.edges.find((e) => e.kind === 'bind');
  assert.equal(bind.from, 'cap:kv');
  assert.equal(bind.to, 'prov:dev:redis');
});

test('effects point at the capability behind the alias', () => {
  const graph = buildGraph(fixture());
  const effect = graph.edges.find((e) => e.kind === 'effect');
  assert.equal(effect.from, 'op:Shop.place');
  assert.equal(effect.to, 'cap:kv');
  assert.equal(effect.label, 'store.insert');
});

test('a job runs its saga, and steps chain to calls and compensations', () => {
  const graph = buildGraph(fixture());
  const has = (from, to, kind) => graph.edges.some((e) => e.from === from && e.to === to && e.kind === kind);
  assert.ok(has('job:Shop.ship', 'saga:Shop.shipping', 'runs'));
  assert.ok(has('saga:Shop.shipping', 'step:Shop.shipping.reserve', 'seq'));
  assert.ok(has('step:Shop.shipping.reserve', 'op:Shop.place', 'calls'));
  assert.ok(has('step:Shop.shipping.reserve', 'op:Shop.cancel', 'compensate'));
});

test('types are opt-in and only declared names become nodes', () => {
  const withTypes = buildGraph(fixture());
  assert.ok(withTypes.edges.some((e) => e.kind === 'type' && e.to === 'type:Order'));

  const without = buildGraph(fixture(), { types: false });
  assert.ok(!without.nodes.some((n) => n.kind === 'type'));
  assert.ok(!without.edges.some((e) => e.kind === 'type'));
});

test('a diagnostic lands on the smallest node containing its line', () => {
  const graph = buildGraph(fixture(), { types: false });
  attachDiagnostics(graph, [
    { code: 'A050', severity: 'error', message: 'nope', file: 'shop/main.arc', range: { line: 14, col: 1, endLine: 14, endCol: 2 } },
  ]);
  const node = graph.nodes.find((n) => n.id === 'op:Shop.place');
  assert.equal(node.diagnostics?.length, 1);
  assert.equal(graph.diagnostics[0].node, 'op:Shop.place');
});

test('one environment at a time drops the other providers and their binds', () => {
  const ast = fixture();
  ast.environments.push({
    kind: 'environment',
    name: 'prod',
    binds: [{ kind: 'bind', alias: 'store', provider: 'postgres', args: {}, guarantees: [], loc: loc(50) }],
    deploy: null,
    loc: loc(49),
  });

  const all = buildGraph(ast, { types: false });
  assert.equal(all.nodes.filter((n) => n.kind === 'provider').length, 2);
  assert.equal(all.edges.filter((e) => e.kind === 'bind').length, 2);

  const dev = buildGraph(ast, { types: false, env: 'dev' });
  const providers = dev.nodes.filter((n) => n.kind === 'provider');
  assert.equal(providers.length, 1);
  assert.equal(providers[0].label, 'redis');
  assert.equal(providers[0].env, 'dev');
  assert.equal(dev.edges.filter((e) => e.kind === 'bind').length, 1);

  const prod = buildGraph(ast, { types: false, env: 'prod' });
  assert.deepEqual(prod.nodes.filter((n) => n.kind === 'provider').map((n) => n.label), ['postgres']);
});

test('a neighbourhood is the node, its wires and their far ends', () => {
  const graph = {
    nodes: ['a', 'b', 'c', 'd'].map((id) => ({ id, kind: 'op' })),
    edges: [
      { id: 'a->b:calls', from: 'a', to: 'b', kind: 'calls' },
      { id: 'c->b:calls', from: 'c', to: 'b', kind: 'calls' },
      { id: 'b->d:seq', from: 'b', to: 'd', kind: 'seq' },
    ],
  };
  const around = neighbourhood(graph, 'b');
  assert.deepEqual([...around.nodes].sort(), ['a', 'b', 'c', 'd']);
  assert.equal(around.edges.size, 3);
  const aroundA = neighbourhood(graph, 'a');
  assert.deepEqual([...aroundA.nodes].sort(), ['a', 'b']);
  assert.deepEqual([...aroundA.edges], ['a->b:calls']);
});
