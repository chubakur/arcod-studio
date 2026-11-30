import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph } from '../src/layout.mjs';

const node = (id, kind, group) => ({ id, kind, label: id, ...(group ? { group } : {}) });

test('kinds read left to right: service, op, capability, provider', () => {
  const layout = layoutGraph({
    nodes: [node('svc:S', 'service'), node('op:S.a', 'op'), node('cap:kv', 'capability'), node('prov:dev:redis', 'provider')],
    edges: [],
    groups: [{ id: 'svc:S', kind: 'service', name: 'S' }],
  });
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
  const layout = layoutGraph({
    nodes: [
      node('svc:A', 'service', 'svc:A'),
      node('cap:kv', 'capability'),
      node('cap:ids', 'capability'),
      node('cap:queue', 'capability'),
    ],
    edges: [],
    groups: [{ id: 'svc:A', kind: 'service', name: 'A' }],
  });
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
