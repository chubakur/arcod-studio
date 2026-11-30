import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph } from '../src/layout.mjs';

const node = (id, kind, group) => ({ id, kind, label: id, ...(group ? { group } : {}) });

test('kinds read left to right: service, op, capability, provider', () => {
  const layout = layoutGraph({
    nodes: [node('svc:S', 'service'), node('op:S.a', 'op'), node('cap:kv', 'capability'), node('prov:dev:redis', 'provider')],
    edges: [],
    groups: [{ id: 'svc:S', kind: 'service', name: 'S' }],
  }, { refs: true });
  const x = (id) => layout.nodes.find((n) => n.id === id).x;
  assert.ok(x('svc:S') < x('op:S.a'));
  assert.ok(x('op:S.a') < x('cap:kv'));
  assert.ok(x('cap:kv') < x('prov:dev:redis'));
});

test('a service is a lane: its ops stay inside it, the next service sits below', () => {
  const layout = layoutGraph({
    nodes: [
      node('svc:A', 'service', 'svc:A'),
      node('op:A.x', 'op', 'svc:A'),
      node('op:A.y', 'op', 'svc:A'),
      node('svc:B', 'service', 'svc:B'),
      node('op:B.z', 'op', 'svc:B'),
    ],
    edges: [],
    groups: [
      { id: 'svc:A', kind: 'service', name: 'A' },
      { id: 'svc:B', kind: 'service', name: 'B' },
    ],
  });
  const at = (id) => layout.nodes.find((n) => n.id === id);
  assert.equal(at('op:A.x').x, at('op:A.y').x);
  assert.ok(at('op:A.x').y !== at('op:A.y').y);
  assert.ok(at('svc:B').y > at('op:A.y').y);
  assert.ok(at('op:B.z').y > at('op:A.y').y);
});

test('saga steps sit right of operations', () => {
  const layout = layoutGraph({
    nodes: [
      node('svc:S', 'service', 'svc:S'),
      node('op:S.a', 'op', 'svc:S'),
      node('saga:S.s', 'saga', 'svc:S'),
      node('step:S.s.one', 'step', 'svc:S'),
    ],
    edges: [],
    groups: [{ id: 'svc:S', kind: 'service', name: 'S' }],
  });
  const x = (id) => layout.nodes.find((n) => n.id === id).x;
  assert.ok(x('op:S.a') < x('saga:S.s'));
  assert.ok(x('saga:S.s') < x('step:S.s.one'));
});

test('a cycle cannot stall the layout', () => {
  const layout = layoutGraph({
    nodes: [node('op:A.p', 'op', 'svc:A'), node('op:A.q', 'op', 'svc:A')],
    edges: [
      { id: 'p->q', from: 'op:A.p', to: 'op:A.q', kind: 'compensate' },
      { id: 'q->p', from: 'op:A.q', to: 'op:A.p', kind: 'calls' },
    ],
    groups: [{ id: 'svc:A', kind: 'service', name: 'A' }],
  });
  for (const n of layout.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
  assert.ok(layout.height > 0 && layout.width > 0);
});

test('rails spread over the lane band', () => {
  const layout = layoutGraph(
    {
      nodes: [
        node('svc:A', 'service', 'svc:A'),
        node('cap:kv', 'capability'),
        node('cap:ids', 'capability'),
        node('cap:queue', 'capability'),
      ],
      edges: [],
      groups: [{ id: 'svc:A', kind: 'service', name: 'A' }],
    },
    { refs: true },
  );
  const caps = layout.nodes.filter((n) => n.kind === 'capability');
  assert.equal(caps.length, 3);
  assert.equal(new Set(caps.map((n) => n.x)).size, 1, 'one rail column');
  assert.ok(caps[0].y < caps[1].y && caps[1].y < caps[2].y);
});

test('groups wrap their members', () => {
  const layout = layoutGraph({
    nodes: [node('svc:A', 'service', 'svc:A'), node('op:A.x', 'op', 'svc:A')],
    edges: [],
    groups: [{ id: 'svc:A', kind: 'service', name: 'A' }],
  });
  const hull = layout.groups[0];
  const op = layout.nodes.find((n) => n.id === 'op:A.x');
  assert.ok(hull.x <= op.x && hull.x + hull.w >= op.x + op.w);
  assert.ok(hull.y <= op.y && hull.y + hull.h >= op.y + op.h);
});

test('an empty module lays out without NaN', () => {
  const layout = layoutGraph({ nodes: [], edges: [], groups: [] });
  assert.equal(layout.nodes.length, 0);
  assert.ok(Number.isFinite(layout.width) && Number.isFinite(layout.height));
  assert.ok(layout.width > 0 && layout.height > 0);
});

// ------------------------------------------------------- the reference layer
const module_ = () => ({
  nodes: [
    node('svc:A', 'service', 'svc:A'),
    node('op:A.a', 'op', 'svc:A'),
    node('op:A.b', 'op', 'svc:A'),
    node('cap:kv', 'capability'),
    node('prov:dev:redis', 'provider'),
    node('type:Task', 'type'),
  ],
  edges: [
    { id: 'e1', from: 'svc:A', to: 'cap:kv', kind: 'uses' },
    { id: 'e2', from: 'op:A.a', to: 'cap:kv', kind: 'effect' },
    { id: 'e3', from: 'cap:kv', to: 'prov:dev:redis', kind: 'bind' },
    { id: 'e4', from: 'op:A.a', to: 'type:Task', kind: 'type' },
    { id: 'e5', from: 'op:A.a', to: 'op:A.b', kind: 'calls' },
  ],
  groups: [{ id: 'svc:A', kind: 'service', name: 'A' }],
});

test('by default the canvas is flow only: no capabilities, providers or types', () => {
  const layout = layoutGraph(module_());
  const kinds = layout.nodes.map((n) => n.kind).sort();
  assert.deepEqual(kinds, ['op', 'op', 'service']);
  assert.deepEqual(layout.edges.map((e) => e.kind), ['calls']);
});

test('the reference layer is one flag away, and keeps every relation', () => {
  const layout = layoutGraph(module_(), { refs: true });
  assert.equal(layout.nodes.length, 6);
  const kinds = layout.edges.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ['bind', 'calls', 'effect', 'type', 'uses']);
});

test('hiding the reference layer narrows the picture instead of leaving a gap', () => {
  const flow = layoutGraph(module_());
  const full = layoutGraph(module_(), { refs: true });
  assert.ok(flow.width < full.width);
  // every flow node keeps its column, so a lane does not jump when refs come back
  const a = flow.nodes.find((n) => n.id === 'op:A.a');
  const b = full.nodes.find((n) => n.id === 'op:A.a');
  assert.equal(a.x, b.x);
});

test('an external call is flow, not a rail: it survives the refs layer being off', () => {
  const graph = {
    nodes: [node('wf:W', 'workflow', 'wf:W'), node('step:W.s', 'step', 'wf:W'), node('op:X.y', 'external')],
    edges: [
      { id: 'e1', from: 'wf:W', to: 'step:W.s', kind: 'seq' },
      { id: 'e2', from: 'step:W.s', to: 'op:X.y', kind: 'calls' },
    ],
    groups: [{ id: 'wf:W', kind: 'workflow', name: 'W' }],
  };
  const layout = layoutGraph(graph);
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.length, 2);
});

test('a hidden kind takes its column and its edges out of the picture', () => {
  const graph = {
    nodes: [
      node('svc:S', 'service', 'svc:S'),
      node('op:S.a', 'op', 'svc:S'),
      node('cap:kv', 'capability'),
      node('type:Order', 'type'),
    ],
    edges: [
      { id: 'e1', from: 'svc:S', to: 'cap:kv', kind: 'uses', label: 'store' },
      { id: 'e2', from: 'op:S.a', to: 'type:Order', kind: 'type', label: 'result' },
    ],
    groups: [{ id: 'svc:S', kind: 'service', name: 'S' }],
  };
  const all = layoutGraph(graph, { refs: true });
  const hidden = layoutGraph(graph, { refs: true, hide: new Set(['type']) });
  assert.equal(all.nodes.length, 4);
  assert.equal(hidden.nodes.length, 3);
  // The edge into the hidden node goes with it — a wire to nowhere is a bug.
  assert.deepEqual(hidden.edges.map((e) => e.id), ['e1']);
  // And the remaining columns close up instead of leaving a hole.
  assert.ok(hidden.width < all.width);
});

test('hiding does not delete the node from the model, only from the picture', () => {
  const graph = {
    nodes: [node('svc:S', 'service'), node('type:Order', 'type')],
    edges: [],
    groups: [],
  };
  const hidden = layoutGraph(graph, { refs: true, hide: ['type'] });
  assert.equal(hidden.nodes.length, 1);
  assert.equal(graph.nodes.length, 2);
});
