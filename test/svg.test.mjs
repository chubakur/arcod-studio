import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph } from '../src/layout.mjs';
import { edgeStyle, renderSvg } from '../src/svg.mjs';

// A renderer that draws nothing is the worst kind of bug: the data is right, the
// counts are right, and the picture is empty. These tests read the markup.
const node = (id, kind, group) => ({ id, kind, label: id, ...(group ? { group } : {}) });

const module_ = () => ({
  nodes: [
    node('svc:A', 'service', 'svc:A'),
    node('op:A.a', 'op', 'svc:A'),
    node('op:A.b', 'op', 'svc:A'),
    node('cap:kv', 'capability'),
  ],
  edges: [
    // a flow edge, then two reference edges — a module like video-platform has
    // nothing but the latter, and it still has to draw something.
    { id: 'e1', from: 'op:A.a', to: 'op:A.b', kind: 'calls' },
    { id: 'e2', from: 'svc:A', to: 'cap:kv', kind: 'uses' },
    { id: 'e3', from: 'op:A.a', to: 'cap:kv', kind: 'effect' },
  ],
  groups: [{ id: 'svc:A', kind: 'service', name: 'A' }],
});

// '<g class="edges">' is the container, '<g class="edge kind-...">' is one edge.
const countEdges = (svg) => (svg.match(/<g class="edge /g) ?? []).length;

test('the flow layer draws flow edges and nothing else', () => {
  const graph = module_();
  const svg = renderSvg(graph, layoutGraph(graph), {});
  assert.equal(countEdges(svg), 1);
  assert.ok(svg.includes('kind-calls'));
  assert.ok(!svg.includes('kind-uses'));
});

test('with the reference layer on, reference edges are drawn too', () => {
  const graph = module_();
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  assert.equal(countEdges(svg), 3);
  assert.ok(svg.includes('class="edge kind-uses ref"'));
  assert.ok(svg.includes('class="edge kind-calls flow"'));
});

test('a module with only references is not an empty picture', () => {
  const graph = module_();
  graph.edges = graph.edges.filter((edge) => edge.kind !== 'calls');
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  assert.equal(countEdges(svg), 2);
});

test('every edge gets a path with a real d attribute', () => {
  const graph = module_();
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  // Arrow markers are paths too; the edge itself is inside a <g class="edge">.
  const edges = svg.matchAll(/<g class="edge[^>]*><path d="([^"]+)"/g);
  let seen = 0;
  for (const edge of edges) {
    seen += 1;
    assert.match(edge[1], /^M [\d.]+ [\d.]+ C/, 'edge paths must be curves from a real point');
  }
  assert.equal(seen, 3);
});

test('every edge says which two nodes it connects', () => {
  const graph = module_();
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  for (const edge of graph.edges) {
    assert.ok(
      svg.includes('data-from="' + edge.from + '" data-to="' + edge.to + '" data-kind="' + edge.kind + '"'),
      'edge ' + edge.id + ' must carry its endpoints, the canvas dims by them',
    );
  }
});

test('references are quieter than flow, and a type is the quietest thing drawn', () => {
  assert.ok(edgeStyle('type').opacity < edgeStyle('effect').opacity);
  assert.ok(edgeStyle('effect').opacity < edgeStyle('uses').opacity);
  assert.ok(edgeStyle('uses').opacity < edgeStyle('calls').opacity);
  assert.equal(edgeStyle('calls').width > edgeStyle('type').width, true);
});

test('a type reference carries no arrowhead, a call does', () => {
  const graph = module_();
  graph.nodes.push(node('type:Video', 'type'));
  graph.edges.push({ id: 'e4', from: 'op:A.a', to: 'type:Video', kind: 'type' });
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  const typeEdge = /<g class="edge kind-type[^>]*>(<path[^>]*>)/.exec(svg)[1];
  const callEdge = /<g class="edge kind-calls[^>]*>(<path[^>]*>)/.exec(svg)[1];
  assert.ok(!typeEdge.includes('marker-end'), 'a 0.8px dotted line with an arrow is a smudge');
  assert.ok(callEdge.includes('marker-end'));
});

test('an alias is printed once, not once per wire that carries it', () => {
  const graph = {
    nodes: [node('svc:A', 'service'), node('cap:db', 'capability'), node('prov:dev:pg', 'provider')],
    edges: [
      { id: 'e1', from: 'svc:A', to: 'cap:db', kind: 'uses', label: 'store' },
      { id: 'e2', from: 'cap:db', to: 'prov:dev:pg', kind: 'bind', label: 'store' },
    ],
    groups: [],
  };
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  assert.equal((svg.match(/>store</g) ?? []).length, 1, 'the same word twice in one corridor is noise');
});

test('a binding that names something the use edge does not is still printed', () => {
  const graph = {
    nodes: [node('svc:A', 'service'), node('cap:db', 'capability'), node('prov:dev:pg', 'provider')],
    edges: [
      { id: 'e1', from: 'svc:A', to: 'cap:db', kind: 'uses', label: 'store' },
      { id: 'e2', from: 'cap:db', to: 'prov:dev:pg', kind: 'bind', label: 'replica' },
    ],
    groups: [],
  };
  const svg = renderSvg(graph, layoutGraph(graph, { refs: true }), { refs: true });
  assert.ok(svg.includes('>store<'));
  assert.ok(svg.includes('>replica<'));
});
