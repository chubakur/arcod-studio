import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The static build is the same code that runs on GitHub Pages, so it is worth a
// test on the machine too: parse, project, edit, and let the browser compiler be
// the gate. Skipped when the compiler has not been vendored.
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const VENDOR = join(ROOT, 'web', 'vendor', 'arcod', 'parser.js');
const SOURCE = resolve(ROOT, '..', 'arcod', 'examples', 'tasks', 'main.arc');
const skip = !existsSync(VENDOR) || !existsSync(SOURCE) ? 'run scripts/vendor-arcod.mjs first' : false;

test('the in-tab backend projects a real spec', { skip }, async () => {
  const { createStaticBackend } = await import('../web/static-backend.mjs');
  const backend = createStaticBackend({ source: readFileSync(SOURCE, 'utf8'), name: 'main.arc' });
  const payload = await backend.load('all', 'auto');
  assert.equal(payload.module.name, 'tasks');
  assert.ok(payload.nodes.some((n) => n.id === 'op:TaskBoard.create'));
  assert.ok(payload.layout.nodes.length > 0 && payload.layout.width > 0);
  // no impl files in a browser, so W018 would be noise on every templated op
  assert.equal(payload.diagnostics.filter((d) => d.code === 'W018').length, 0);
});

test('the in-tab backend renames and keeps its own references', { skip }, async () => {
  const { createStaticBackend } = await import('../web/static-backend.mjs');
  const backend = createStaticBackend({ source: readFileSync(SOURCE, 'utf8'), name: 'main.arc' });
  const result = await backend.rename({ nodeId: 'op:TaskBoard.create', name: 'createTask' });
  assert.equal(result.ok, true, result.error);
  assert.ok(backend.text.includes('public op createTask('));
  assert.ok(backend.text.includes('createTask('), 'the example calls the new name too');
  assert.equal(result.renamed.to, 'op:TaskBoard.createTask');
});

test('the in-tab backend refuses what the compiler refuses', { skip }, async () => {
  const { createStaticBackend } = await import('../web/static-backend.mjs');
  const backend = createStaticBackend({ source: readFileSync(SOURCE, 'utf8'), name: 'main.arc' });
  const before = backend.text;
  // Refused before the text changes: an example calls it, and the refusal names
  // the examples so the caller can decide whether to take them too.
  const result = await backend.deleteOp({ nodeId: 'op:TaskBoard.create' });
  assert.equal(result.ok, false);
  assert.equal(result.blockedBy.length, 3);
  assert.match(result.error, /example/);
  assert.equal(backend.text, before, 'the text must be exactly what it was');

  const cut = await backend.deleteOp({ nodeId: 'op:TaskBoard.create', cascade: result.blockedBy.map((e) => e.name) });
  assert.equal(cut.ok, true, cut.error);
  assert.ok(!backend.text.includes('op create('));
  assert.equal(cut.removedExamples.length, 3);
});

test('a project can be created in the tab from the compiler template', { skip }, async () => {
  const { createStaticBackend } = await import('../web/static-backend.mjs');
  const backend = createStaticBackend({ source: readFileSync(SOURCE, 'utf8'), name: 'main.arc' });
  const made = await backend.newProject({ name: 'Todo-List' });
  assert.equal(made.ok, true, made.error);
  assert.equal(made.created, 'todo-list');
  assert.equal(backend.name, 'todo-list.arc', 'the tab is looking at the new spec');
  assert.ok(backend.text.startsWith('module todo_list @0.1.0 {'));
  assert.deepEqual(made.files, ['main.arc', '.gitignore', 'impl/README.md']);
  assert.ok(made.payload.nodes.length > 0);
  assert.equal(made.payload.diagnostics.filter((d) => d.severity === 'error').length, 0);

  const bad = await backend.newProject({ name: '../etc' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /starts with a letter/);
});

test('a valid clause edit lands and a broken one does not', { skip }, async () => {
  const { createStaticBackend } = await import('../web/static-backend.mjs');
  const backend = createStaticBackend({ source: readFileSync(SOURCE, 'utf8'), name: 'main.arc' });
  const ok = await backend.edit({ nodeId: 'op:TaskBoard.create', field: 'returns', value: 'Task?' });
  assert.equal(ok.ok, true, ok.error);
  assert.ok(backend.text.includes('-> Task? {'));

  const before = backend.text;
  const bad = await backend.edit({ nodeId: 'op:TaskBoard.create', field: 'returns', value: 'Task{' });
  assert.equal(bad.ok, false);
  assert.equal(backend.text, before);
});

test('an edit answers in the view the canvas was in', { skip }, async () => {
  const { createStaticBackend } = await import('../web/static-backend.mjs');
  const backend = createStaticBackend({ source: readFileSync(SOURCE, 'utf8'), name: 'main.arc' });
  const initial = await backend.load('all', 'auto');
  assert.equal(initial.refs, true, 'tasks has no flow edges, so refs are on');
  const result = await backend.edit({ nodeId: 'op:TaskBoard.create', field: 'route', value: 'POST /v9/x' });
  assert.equal(result.ok, true, result.error);
  // The payload an edit returns becomes the canvas: losing refs here would make
  // the picture jump on every save.
  assert.equal(result.payload.refs, true);
  assert.equal(result.payload.layout.nodes.length, initial.layout.nodes.length);
});
