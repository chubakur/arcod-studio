import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clausePreview,
  effectChoices,
  errorChoices,
  knownRoutes,
  parseRoute,
  pathParams,
  routeIssues,
  routeValue,
  splitList,
  typeChoices,
} from '../web/fields.js';

// A graph shaped like the payload the inspector actually sees.
const graph = {
  nodes: [
    { id: 'svc:Trips', kind: 'service', label: 'Trips' },
    { id: 'op:Trips.create', kind: 'op', label: 'create', details: { route: 'POST /v1/trips', params: ['body: Body'], errors: ['Invalid'] } },
    { id: 'op:Trips.get', kind: 'op', label: 'get', details: { route: 'GET /v1/trips/:tripId', params: ['id: TripId'], errors: ['NotFound', 'Invalid'] } },
    { id: 'cap:sql', kind: 'capability', label: 'sql' },
    { id: 'type:Trip', kind: 'type', label: 'Trip', details: { definition: 'record {\n  id: TripId\n}' } },
    { id: 'type:TripId', kind: 'type', label: 'TripId', details: { definition: 'string' } },
  ],
  edges: [{ id: 'e1', kind: 'uses', from: 'svc:Trips', to: 'cap:sql', label: 'store' }],
};

test('a route splits into a method and a path, and comes back unchanged', () => {
  assert.deepEqual(parseRoute('POST /v1/trips/:tripId'), { method: 'POST', path: '/v1/trips/:tripId' });
  assert.equal(routeValue('post', 'v1/trips'), 'POST /v1/trips');
  assert.equal(routeValue('GET', ''), '');
});

test('path params are read out of the path', () => {
  assert.deepEqual(pathParams('/v1/trips/:tripId/stops/:stopId'), ['tripId', 'stopId']);
  assert.deepEqual(pathParams('/v1/trips'), []);
});

test('a path param the operation does not declare is called out — and nothing else is', () => {
  const issues = routeIssues('GET /v1/trips/:tripId', ['id']);
  assert.ok(issues.some((i) => i.level === 'note' && i.text.includes(':tripId')));
  // A declared body/query parameter is not a mistake; only the compiler's own
  // rule is mirrored here, or every route would carry three false notes.
  assert.deepEqual(routeIssues('POST /v1/tasks', ['body', 'title']), []);
});

test('a broken route is marked bad, not merely noted', () => {
  assert.equal(routeIssues('GET v1/trips', []).some((i) => i.level === 'bad'), true);
  assert.equal(routeIssues('GET /v1/a b', []).some((i) => i.level === 'bad'), true);
  assert.deepEqual(routeIssues('POST /v1/trips', ['body']).filter((i) => i.level === 'bad'), []);
});

test('known routes are unique and sorted — a second service can reuse the first shape', () => {
  assert.deepEqual(knownRoutes(graph), ['/v1/trips', '/v1/trips/:tripId']);
});

test('declared types are offered with a one-line definition', () => {
  const choices = typeChoices(graph).map((c) => c.name);
  assert.deepEqual(choices, ['Trip', 'TripId']);
  assert.equal(typeChoices(graph).find((c) => c.name === 'Trip').definition, 'record { id: TripId }');
});

test('errors already in the module come before the vocabulary', () => {
  const choices = errorChoices(graph).map((c) => c.value);
  assert.deepEqual(choices.slice(0, 2), ['Invalid', 'NotFound']);
  assert.ok(choices.includes('Conflict'));
});

test('effects are exactly the ones the capability allows, under the service alias', () => {
  const choices = effectChoices(graph, 'svc:Trips');
  const values = choices.map((c) => c.value);
  assert.ok(values.includes('store.fetch'));
  assert.ok(values.includes('store.update'));
  assert.equal(values.includes('store.nonsense'), false);
  const fetch = choices.find((c) => c.value === 'store.fetch');
  assert.equal(fetch.capability, 'sql');
  assert.ok(fetch.signature.startsWith('fetch('));
});

test('a service with no uses edge suggests nothing rather than guessing', () => {
  assert.deepEqual(effectChoices(graph, 'svc:Other'), []);
});

test('a list value round-trips, and none is not a name', () => {
  assert.deepEqual(splitList('store.fetch, store.update'), ['store.fetch', 'store.update']);
  assert.deepEqual(splitList('none'), []);
  assert.equal(clausePreview('errors', 'Invalid, NotFound'), 'errors: Invalid, NotFound');
  assert.equal(clausePreview('route', 'POST /v1/trips'), 'route: "POST /v1/trips"');
});
