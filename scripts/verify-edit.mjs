#!/usr/bin/env node
// The edit loop is a transaction, and a transaction needs an end-to-end check:
// a real server, a real file, a real `arcod check`. Unit tests prove the splice;
// this proves nothing reaches disk that the compiler has not accepted.

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = join(ROOT, 'bin', 'arcod-graph.mjs');
const SOURCE = resolve(ROOT, '..', 'arcod', 'examples', 'tasks');
const PORT = 8300 + Math.floor(Math.random() * 200);
const BASE = 'http://127.0.0.1:' + PORT;

const dir = mkdtempSync(join(tmpdir(), 'arcod-studio-edit-'));
const specFile = join(dir, 'main.arc');
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
}

async function waitForServer(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(BASE + '/graph.json');
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}

async function post(body) {
  return post2('/api/edit', body);
}

// The same check the server gates on, run from the outside: a removal that no
// longer compiles would be caught here even if the server's gate had a hole.
function checkClean() {
  try {
    execFileSync(process.execPath, [join(resolve(ROOT, '..', 'arcod'), 'bin', 'arcod.mjs'), 'check', specFile], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function post2(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

cpSync(SOURCE, dir, { recursive: true });
const before = readFileSync(specFile, 'utf8');
const child = spawn(process.execPath, [CLI, dir, '--serve', String(PORT)], { stdio: 'ignore' });

try {
  await waitForServer();

  // ---- undo is one step: the bytes before the last accepted transaction
  check(
    'undo with nothing done is refused',
    (await post2('/api/undo', {})).status === 409,
  );
  const firstEdit = await post2('/api/edit', { nodeId: 'op:TaskBoard.create', field: 'post', value: 'result != null && result.id != null' });
  check('an edit arms the undo', firstEdit.status === 200 && firstEdit.body.undo?.available === true);
  const undone = await post2('/api/undo', {});
  check('undo puts the file back byte for byte', undone.status === 200 && readFileSync(specFile, 'utf8') === before);
  check('undo says what it undid', undone.body.undone === 'post: result != null && result.id != null', String(undone.body.undone));
  check('a second undo is refused, not invented', (await post2('/api/undo', {})).status === 409);
  check('the file is still the original after the undo pair', readFileSync(specFile, 'utf8') === before);

  const graph = await (await fetch(BASE + '/graph.json')).json();
  const op = graph.nodes.find((n) => n.kind === 'op' && n.details?.route);
  check('graph exposes an editable operation', Boolean(op), op?.id);

  const routeBefore = op.details.route;
  const routeAfter = 'POST /v9/studio';

  const saved = await post({ nodeId: op.id, field: 'route', value: routeAfter });
  const text = readFileSync(specFile, 'utf8');
  check('a valid edit answers ok', saved.status === 200 && saved.body.ok === true);
  check('the value landed in the file', text.includes('"' + routeAfter + '"'));
  check('exactly one line changed', diffLines(before, text).length === 1, String(diffLines(before, text).length));
  check('the rest of the file is byte-identical', normalize(before, routeBefore) === normalize(text, routeAfter));

  const invalid = await post({ nodeId: op.id, field: 'route', value: 'nonsense' });
  check('a malformed value is refused with 400', invalid.status === 400 && !invalid.body.ok);

  const afterInvalid = readFileSync(specFile, 'utf8');
  const broken = await post({ nodeId: op.id, field: 'errors', value: 'BogusError' });
  const afterBroken = readFileSync(specFile, 'utf8');
  check('an edit the compiler rejects answers 422', broken.status === 422 && broken.body.reverted === true);
  check('the rejected edit is not on disk', !afterBroken.includes('BogusError'));
  check('the file is unchanged after a revert', afterBroken === afterInvalid);

  // ---- add and remove an operation through the same gate
  const baseline = readFileSync(specFile, 'utf8');
  const service = graph.nodes.find((n) => n.kind === 'service');
  const added = await post2('/api/add-op', {
    serviceName: service.label,
    name: 'studioProbe',
    route: 'POST /v9/probe',
    returns: 'string',
  });
  const withProbe = readFileSync(specFile, 'utf8');
  check('a new operation is accepted', added.status === 200 && added.body.ok === true, added.body.error);
  check('the block landed inside the contract', withProbe.includes('public op studioProbe() -> string {'));
  check('the new block keeps the contract indent', withProbe.includes('\n    public op studioProbe'));

  const removed = await post2('/api/delete-op', { nodeId: added.body.added });
  const afterRemoval = readFileSync(specFile, 'utf8');
  check('the operation can be removed again', removed.status === 200 && removed.body.ok === true, removed.body.error);
  check('the block is gone', !afterRemoval.includes('studioProbe'));
  check('add then delete restores the file byte for byte', afterRemoval === baseline);

  // ---- rename rewrites the declaration and its references
  // A single-line return type: replacing a multi-line record is a legitimate
  // multi-line diff, and this check is about the line, not the type.
  const opNode = graph.nodes.find(
    (n) => n.kind === 'op' && n.details?.route && n.details?.returns && !n.details.returns.includes('{'),
  );
  const oldName = opNode.label;
  const renamed = await post2('/api/rename', { nodeId: opNode.id, name: oldName + 'Renamed' });
  const afterRename = readFileSync(specFile, 'utf8');
  check('a rename is accepted', renamed.status === 200 && renamed.body.ok === true, renamed.body.error);
  check('the declaration carries the new name', afterRename.includes('op ' + oldName + 'Renamed('));
  check('the old name is gone from the source', !new RegExp('\\b' + oldName + '\\b(?!Renamed)').test(afterRename));
  const restored = await post2('/api/rename', { nodeId: renamed.body.renamed.to, name: oldName });
  check('renaming back restores the file', readFileSync(specFile, 'utf8') === baseline);

  // ---- returns is a header edit, not a clause
  const beforeReturns = readFileSync(specFile, 'utf8');
  const typed = await post2('/api/edit', { nodeId: opNode.id, field: 'returns', value: 'string' });
  const afterReturns = readFileSync(specFile, 'utf8');
  check('a return type can be changed', typed.status === 200 && typed.body.ok === true, typed.body.error);
  check('the arrow line changed, nothing else', diffLines(beforeReturns, afterReturns).length === 1);
  const badReturn = await post2('/api/edit', { nodeId: opNode.id, field: 'returns', value: 'Map{' });
  check('a malformed return type is refused', badReturn.status === 400);
  await post2('/api/edit', { nodeId: opNode.id, field: 'returns', value: (opNode.details?.returns ?? 'string') });
  check('the module is back to its baseline', readFileSync(specFile, 'utf8') === baseline);

  // ---- a clause is a line: it can leave and come back
  // The inspector's chip lists start empty and can be emptied, so the two
  // directions have to be exercised on a real file: the delete must take the
  // line and nothing beside it, the insert must land at the author's indent.
  const clauseOp = graph.nodes.find((n) => n.kind === 'op' && n.details?.route && (n.details?.errors ?? []).length > 0);
  const withClause = readFileSync(specFile, 'utf8');
  const clauseIndent = (text) => (/\n([ \t]+)errors:/.exec(text) ?? [])[1] ?? '';
  const indentBefore = clauseIndent(withClause);
  const countClause = (text) => (text.match(/\n[ \t]+errors:/g) ?? []).length;

  const dropped = await post2('/api/edit', { nodeId: clauseOp.id, field: 'errors', value: '' });
  const afterDrop = readFileSync(specFile, 'utf8');
  check('a clause can be removed', dropped.status === 200 && dropped.body.ok === true, dropped.body.error);
  check('exactly one clause line is gone', countClause(afterDrop) === countClause(withClause) - 1, countClause(afterDrop) + ' vs ' + countClause(withClause));
  check(
    'removing a clause deletes exactly one line',
    afterDrop.split('\n').length === withClause.split('\n').length - 1,
    afterDrop.split('\n').length + ' vs ' + withClause.split('\n').length,
  );

  const back = await post2('/api/edit', {
    nodeId: clauseOp.id,
    field: 'errors',
    value: clauseOp.details.errors.join(', '),
  });
  const afterBack = readFileSync(specFile, 'utf8');
  check('a missing clause is inserted again', back.status === 200 && back.body.ok === true, back.body.error);
  check('the clause is back with the same names', afterBack.includes('errors: ' + clauseOp.details.errors.join(', ')));
  check('the re-added clause keeps the author indent', clauseIndent(afterBack) === indentBefore, JSON.stringify(clauseIndent(afterBack)));
  check(
    'no line is lost or invented by the round trip',
    afterBack.split('\n').sort().join('\n') === withClause.split('\n').sort().join('\n'),
  );

  // ---- a whole new service
  const created = await post2('/api/add-service', { name: 'StudioProbe' });
  const withService = readFileSync(specFile, 'utf8');
  check('a new service is accepted', created.status === 200 && created.body.ok === true, created.body.error);
  check('the service block is in the file', withService.includes('service StudioProbe : http {'));
  check('it compiles with a ping operation', withService.includes('public op ping() -> string {'));
  check('the duplicate is refused', (await post2('/api/add-service', { name: 'StudioProbe' })).status === 400);

  // ---- a type definition, and a rule that the checker actually judges
  const beforeTypeEdit = readFileSync(specFile, 'utf8');
  const typeNode = graph.nodes.find((n) => n.kind === 'type' && n.details?.definition && !n.details.definition.includes('//'));
  const retyped = await post2('/api/edit-type', { nodeId: typeNode.id, value: 'string' });
  const afterTypeEdit = readFileSync(specFile, 'utf8');
  check('a type definition can be rewritten', retyped.status === 200 && retyped.body.ok === true, retyped.body.error);
  check('the type line changed, nothing else', diffLines(beforeTypeEdit, afterTypeEdit).length === 1);
  const guarded = await post2('/api/edit-type', {
    nodeId: (graph.nodes.find((n) => n.kind === 'type' && (n.details?.definition ?? '').includes('//')) ?? {}).id ?? 'type:none',
    value: 'uuid',
  });
  check('a definition with comments is refused instead of flattened', guarded.status === 400, guarded.body.error);

  const ruled = await post2('/api/add-rule', { serviceName: service.label, rule: 'unique Task.priority' });
  const withRule = readFileSync(specFile, 'utf8');
  check('a rule is added inside rules { }', ruled.status === 200 && ruled.body.ok === true, ruled.body.error);
  check('the rule is on its own indented line', /\n {4}unique Task\.priority\n/.test(withRule));
  check(
    'a rule the checker rejects is reverted',
    (await post2('/api/add-rule', { serviceName: service.label, rule: 'unique Task.nope' })).status === 422,
  );

  // ---- a pre/post expression, spliced by its own range
  const guard = graph.nodes.find((n) => n.kind === 'op' && n.details?.post);
  const beforeExpr = readFileSync(specFile, 'utf8');
  const original = guard.details.post;
  const edited = await post2('/api/edit', { nodeId: guard.id, field: 'post', value: original + ' && result != 0' });
  const afterExpr = readFileSync(specFile, 'utf8');
  check('a post condition can be rewritten', edited.status === 200 && edited.body.ok === true, edited.body.error);
  check('the expression landed in the file', afterExpr.includes('post: ' + original + ' && result != 0'));
  check('exactly one line changed for the expression', diffLines(beforeExpr, afterExpr).length === 1);
  check(
    'a dangling operator is refused before the file is touched',
    (await post2('/api/edit', { nodeId: guard.id, field: 'post', value: 'result != ' })).status === 400,
  );
  check(
    'a pre clause that is not there cannot be invented',
    (await post2('/api/edit', { nodeId: guard.id, field: 'pre', value: 'x != null' })).status === 400,
  );

  // ---- a service rename touches its callers, so it is not a one-line splice
  const svcNode = graph.nodes.find((n) => n.kind === 'service');
  const beforeSvc = readFileSync(specFile, 'utf8');
  const renamedSvc = await post2('/api/rename', { nodeId: svcNode.id, name: svcNode.label + 'Api' });
  const afterSvc = readFileSync(specFile, 'utf8');
  check('a service can be renamed', renamedSvc.status === 200 && renamedSvc.body.ok === true, renamedSvc.body.error);
  check(
    'the rename reports how many references it rewrote',
    typeof renamedSvc.body.renamed?.references === 'number',
  );
  check('the old name is gone from the file', !new RegExp('\\b' + svcNode.label + '\\b').test(afterSvc), svcNode.label);
  check('the file still checks clean after the rename', checkClean());
  check(
    'renaming a service to a name a type already uses is refused',
    (await post2('/api/rename', { nodeId: 'svc:' + svcNode.label + 'Api', name: 'Task' })).status === 400,
  );
  const backSvc = await post2('/api/rename', { nodeId: 'svc:' + svcNode.label + 'Api', name: svcNode.label });
  check('renaming it back restores the file', backSvc.status === 200 && readFileSync(specFile, 'utf8') === beforeSvc);

  // ---- a type and a workflow are whole declarations, so they are inserts
  const addedType = await post2('/api/add-type', { name: 'TicketId', definition: 'uuid' });
  const withNewType = readFileSync(specFile, 'utf8');
  check('a type can be created', addedType.status === 200 && addedType.body.ok === true, addedType.body.error);
  check('it lands above the services', withNewType.indexOf('type TicketId') < withNewType.indexOf('service TaskBoard'));
  check('the file still checks clean with the new type', checkClean());
  check(
    'a type that already exists is refused',
    (await post2('/api/add-type', { name: 'Task', definition: 'string' })).status === 400,
  );
  check(
    'a nonsense definition is refused',
    (await post2('/api/add-type', { name: 'Weird', definition: '!!!' })).status === 400,
  );
  const addedWorkflow = await post2('/api/add-workflow', { name: 'Nightly', schedule: '0 3 * * *' });
  check('a workflow can be created', addedWorkflow.status === 200 && addedWorkflow.body.ok === true, addedWorkflow.body.error);
  check('it carries a cron trigger', readFileSync(specFile, 'utf8').includes('trigger cron("0 3 * * *")'));
  check(
    'a cron that is not five fields is refused',
    (await post2('/api/add-workflow', { name: 'Hourly', schedule: 'every hour' })).status === 400,
  );
  check('the file still checks clean with the workflow', checkClean());

  // ---- a type rename is collected from the AST, not from a regex over the text
  // Task is the one with a rule that names it: `unique Task.title`.
  const renamingType = graph.nodes.find((n) => n.id === 'type:Task');
  const beforeTypeRename = readFileSync(specFile, 'utf8');
  const renamedType = await post2('/api/rename', { nodeId: renamingType.id, name: 'Ticket' });
  const afterTypeRename = readFileSync(specFile, 'utf8');
  check('a type can be renamed', renamedType.status === 200 && renamedType.body.ok === true, renamedType.body.error);
  check('the rule path follows the type', afterTypeRename.includes('unique Ticket.title'));
  check('the old name is gone from the file', !new RegExp('\\b' + renamingType.label + '\\b').test(afterTypeRename));
  check('the file still checks clean after the type rename', checkClean());
  check(
    'renaming a type onto a declared name is refused',
    (await post2('/api/rename', { nodeId: 'type:Ticket', name: 'TaskId' })).status === 400,
  );
  const backType = await post2('/api/rename', { nodeId: 'type:Ticket', name: renamingType.label });
  check('renaming the type back restores the file', backType.status === 200 && readFileSync(specFile, 'utf8') === beforeTypeRename);

  // ---- an example is a declaration too: add, edit, rename, delete
  {
    const exDir = mkdtempSync(join(tmpdir(), 'arcod-studio-ex-'));
    cpSync(SOURCE, exDir, { recursive: true });
    const exPort = PORT + 950;
    const exBase = 'http://127.0.0.1:' + exPort;
    const exChild = spawn(process.execPath, [CLI, exDir, '--serve', String(exPort)], { stdio: 'ignore' });
    const postAt = async (path, payload) => {
      const res = await fetch(exBase + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: await res.json() };
    };
    const original = readFileSync(join(exDir, 'main.arc'), 'utf8');
    try {
      for (let i = 0; i < 60; i += 1) {
        try {
          if ((await fetch(exBase + '/graph.json')).ok) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const before = await (await fetch(exBase + '/graph.json')).json();
      check('examples are on the canvas', (before.nodes ?? []).some((n) => n.kind === 'example'), 'no example nodes');
      check(
        'and wired to what they call',
        (before.edges ?? []).some((e) => e.kind === 'example' && e.from.startsWith('example:')),
      );
      const added = await postAt('/api/add-example', { serviceName: 'TaskBoard', name: 'probe_list', op: 'list' });
      check('an example can be added', added.status === 200 && added.body.added === 'example:TaskBoard.probe_list', added.body.error);
      const nodes = (added.body.payload?.nodes ?? []).map((n) => n.id);
      check('it appears as a node', nodes.includes('example:TaskBoard.probe_list'));
      check('and the file checks clean', (added.body.diagnostics ?? []).every((d) => d.severity !== 'error'));
      check(
        'the call it was given is in the file',
        readFileSync(join(exDir, 'main.arc'), 'utf8').includes('let result = list(null, null, null, null)'),
      );
      const edited = await postAt('/api/edit-example', { nodeId: 'example:TaskBoard.probe_list', value: 'result != null' });
      check('its assertion can be rewritten', edited.status === 200 && edited.body.before === 'true' && edited.body.after === 'result != null', edited.body.error);
      const renamed = await postAt('/api/rename', { nodeId: 'example:TaskBoard.probe_list', name: 'probe_page' });
      check('it can be renamed', renamed.status === 200 && renamed.body.renamed?.to === 'example:TaskBoard.probe_page', renamed.body.error);
      const refused = await postAt('/api/add-example', { serviceName: 'TaskBoard', name: 'probe_create', op: 'create' });
      check('a value it cannot invent is refused', refused.status === 400 && /will not invent/.test(refused.body.error ?? ''), refused.body.error);
      const removed = await postAt('/api/delete-example', { nodeId: 'example:TaskBoard.probe_page' });
      check('an example can be deleted', removed.status === 200, removed.body.error);
      check('add, edit, rename, delete leave the file byte for byte as it was', readFileSync(join(exDir, 'main.arc'), 'utf8') === original);
    } catch (error) {
      check('example harness', false, error.message);
    } finally {
      exChild.kill('SIGTERM');
      rmSync(exDir, { recursive: true, force: true });
    }
  }

  // ---- deleting an operation an example calls: refuse first, then cut both
  {
    const delDir = mkdtempSync(join(tmpdir(), 'arcod-studio-del-'));
    cpSync(SOURCE, delDir, { recursive: true });
    const delPort = PORT + 700;
    const delBase = 'http://127.0.0.1:' + delPort;
    const delChild = spawn(process.execPath, [CLI, delDir, '--serve', String(delPort)], { stdio: 'ignore' });
    const postAt = async (path, payload) => {
      const res = await fetch(delBase + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: await res.json() };
    };
    const before = readFileSync(join(delDir, 'main.arc'), 'utf8');
    try {
      for (let i = 0; i < 60; i += 1) {
        try {
          if ((await fetch(delBase + '/graph.json')).ok) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const blocked = await postAt('/api/delete-op', { nodeId: 'op:TaskBoard.create' });
      check('an operation an example calls is not deleted silently', blocked.status === 409, String(blocked.status));
      check('and the refusal names the examples', (blocked.body.blockedBy ?? []).length > 0, JSON.stringify(blocked.body.blockedBy));
      check(
        'the file is untouched by a refusal',
        readFileSync(join(delDir, 'main.arc'), 'utf8') === before,
      );
      const names = (blocked.body.blockedBy ?? []).map((entry) => entry.name);
      const cut = await postAt('/api/delete-op', { nodeId: 'op:TaskBoard.create', cascade: names });
      check('the whole cut is accepted when the examples are named', cut.status === 200 && cut.body.ok === true, cut.body.error);
      const ids = (cut.body.payload?.nodes ?? []).filter((n) => n.kind === 'op').map((n) => n.id);
      check('the operation is gone', !ids.includes('op:TaskBoard.create'), ids.join(','));
      check('and so are its examples', (cut.body.removedExamples ?? []).length === names.length);
      check('what is left still compiles', (cut.body.diagnostics ?? []).every((d) => d.severity !== 'error'));
    } catch (error) {
      check('delete harness', false, error.message);
    } finally {
      delChild.kill('SIGTERM');
      rmSync(delDir, { recursive: true, force: true });
    }
  }

  // ---- a spec that does not exist yet
  {
    const freshRoot = mkdtempSync(join(tmpdir(), 'arcod-studio-new-'));
    cpSync(SOURCE, join(freshRoot, 'seed'), { recursive: true });
    const newPort = PORT + 800;
    const newBase = 'http://127.0.0.1:' + newPort;
    const newChild = spawn(process.execPath, [CLI, join(freshRoot, 'seed'), '--serve', String(newPort), '--samples', freshRoot], { stdio: 'ignore' });
    const postAt = async (path, payload) => {
      const res = await fetch(newBase + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      for (let i = 0; i < 60; i += 1) {
        try {
          if ((await fetch(newBase + '/graph.json')).ok) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const made = await postAt('/api/new-spec', { id: 'billing' });
      check('a spec can be created from the canvas', made.status === 200 && made.body.created === 'billing', made.body.error);
      check('with the compiler template, not an invented one', existsSync(join(freshRoot, 'billing', 'main.arc')));
      check('and it compiles', (made.body.diagnostics ?? []).every((d) => d.severity !== 'error'));
      check('the picture is the new spec', made.body.payload?.sample === 'billing');
      check(
        'creating over an existing spec is refused',
        (await postAt('/api/new-spec', { id: 'billing' })).status === 409,
      );
      check('a name that is a path is refused', (await postAt('/api/new-spec', { id: '../x' })).status === 400);
      check('an empty name is refused', (await postAt('/api/new-spec', { id: '' })).status === 400);
    } catch (error) {
      check('new spec harness', false, error.message);
    } finally {
      newChild.kill('SIGTERM');
      rmSync(freshRoot, { recursive: true, force: true });
    }
  }

  // ---- a directory of specs: one server, the picker in the header
  {
    const samplesRoot = resolve(ROOT, '..', 'arcod', 'examples');
    const samplesPort = PORT + 600;
    const samplesBase = 'http://127.0.0.1:' + samplesPort;
    const samplesChild = spawn(
      process.execPath,
      [CLI, join(samplesRoot, 'tasks'), '--serve', String(samplesPort), '--samples', samplesRoot],
      { stdio: 'ignore' },
    );
    try {
      for (let i = 0; i < 60; i += 1) {
        try {
          if ((await fetch(samplesBase + '/graph.json')).ok) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const postAt = async (path, payload) => {
        const res = await fetch(samplesBase + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return { status: res.status, body: await res.json() };
      };
      const listed = await (await fetch(samplesBase + '/graph.json')).json();
      check('the server lists the specs it can open', Array.isArray(listed.samples) && listed.samples.length > 1, String(listed.samples?.length));
      check('it says which one is open', listed.sample === 'tasks', String(listed.sample));
      const other = listed.samples.find((s) => s.id !== 'tasks');
      const opened = await postAt('/api/open-sample', { id: other.id });
      check('a sample can be opened', opened.status === 200 && opened.body.ok === true, opened.body.error);
      check('the picture is the other module', opened.body.payload?.sample === other.id);
      check(
    'a path that is not a sample is refused',
    (await postAt('/api/open-sample', { id: '../etc' })).status === 400,
      );
      const back = await postAt('/api/open-sample', { id: 'tasks' });
      check('and the first one can be opened again', back.status === 200 && back.body.payload?.sample === 'tasks');
    } catch (error) {
      check('samples harness', false, error.message);
    } finally {
      samplesChild.kill('SIGTERM');
    }
  }

  // ---- watch mode: a save in an editor is the same event as an edit
  {
    const watchDir = mkdtempSync(join(tmpdir(), 'arcod-studio-watch-'));
    cpSync(SOURCE, watchDir, { recursive: true });
    const watchPort = PORT + 500;
    const watchBase = 'http://127.0.0.1:' + watchPort;
    const watchFile = join(watchDir, 'main.arc');
    const watchChild = spawn(process.execPath, [CLI, watchDir, '--serve', String(watchPort), '--watch'], { stdio: 'ignore' });
    try {
      for (let i = 0; i < 60; i += 1) {
        try {
          if ((await fetch(watchBase + '/graph.json')).ok) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const before = await (await fetch(watchBase + '/graph.json')).json();
      check('the payload says it is watching', before.watch === true);
      const text = readFileSync(watchFile, 'utf8');
      writeFileSync(watchFile, text.replace('    // Filter, order and keyset pagination live in the query, not in the body.', ''));
      let after = before;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        after = await (await fetch(watchBase + '/graph.json')).json();
        if (after.version !== before.version) break;
      }
      check('a save on disk bumps the version', after.version > before.version, before.version + ' -> ' + after.version);
      writeFileSync(watchFile, text);
    } catch (error) {
      check('watch harness', false, error.message);
    } finally {
      watchChild.kill('SIGTERM');
      rmSync(watchDir, { recursive: true, force: true });
    }
  }

  // ---- invariant and atomic bodies: a second spec, because these clauses only
  // exist there, and the compiler's range for a call is the one that lies.
  {
    const rulesDir = mkdtempSync(join(tmpdir(), 'arcod-studio-rules-'));
    cpSync(resolve(ROOT, '..', 'arcod', 'examples', 'onetimemessage'), rulesDir, { recursive: true });
    const rulesPort = PORT + 400;
    const rulesBase = 'http://127.0.0.1:' + rulesPort;
    const rulesChild = spawn(process.execPath, [CLI, rulesDir, '--serve', String(rulesPort)], { stdio: 'ignore' });
    const postRules = async (path, body) => {
      const res = await fetch(rulesBase + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      for (let i = 0; i < 60; i += 1) {
        try {
          if ((await fetch(rulesBase + '/graph.json')).ok) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const rulesFile = join(rulesDir, 'main.arc');
      const beforeRules = readFileSync(rulesFile, 'utf8');
      const inv = await postRules('/api/edit-rule', {
        serviceName: 'OneTimeMessage',
        rule: 'read.at_most_once',
        value: 'once(read, by: id, else: Gone) && read != null',
      });
      check('an invariant body can be rewritten', inv.status === 200 && inv.body.ok === true, inv.body.error);
      check('the invariant keeps its named arguments', readFileSync(rulesFile, 'utf8').includes('by: id, else: Gone) && read != null'));
      check('one line changed for the invariant', diffLines(beforeRules, readFileSync(rulesFile, 'utf8')).length === 1);
      const atom = await postRules('/api/edit-rule', { serviceName: 'OneTimeMessage', rule: 'read', value: 'del; get' });
      check('atomic steps can be reordered', atom.status === 200 && atom.body.before === 'get; del' && atom.body.after === 'del; get', atom.body.error);
      check(
        'a step that is not an operation is refused',
        (await postRules('/api/edit-rule', { serviceName: 'OneTimeMessage', rule: 'read', value: 'get; 2x' })).status === 400,
      );
      check(
        'a step the checker rejects is reverted',
        (await postRules('/api/edit-rule', { serviceName: 'OneTimeMessage', rule: 'read', value: 'get; del; put' })).status === 422,
      );
    } catch (error) {
      check('rules harness', false, error.message);
    } finally {
      rulesChild.kill('SIGTERM');
      rmSync(rulesDir, { recursive: true, force: true });
    }
  }

  // ---- an on error handler is a pair: the error and its expression
  const handlerNode = graph.nodes.find((n) => (n.details?.onErrors ?? []).length > 0);
  const handler = handlerNode.details.onErrors[0];
  const beforeHandler = readFileSync(specFile, 'utf8');
  const editedHandler = await post2('/api/edit', {
    nodeId: handlerNode.id,
    field: 'onerror',
    error: handler.error,
    value: handler.expr + ' && ' + handler.expr.split(' ')[0] + ' != null',
  });
  const afterHandler = readFileSync(specFile, 'utf8');
  check('an on error handler can be rewritten', editedHandler.status === 200 && editedHandler.body.ok === true, editedHandler.body.error);
  check('only the handler line changed', diffLines(beforeHandler, afterHandler).length === 1);
  check(
    'the handler is named in the response',
    editedHandler.body.before === handler.expr && editedHandler.body.after === handler.expr + ' && ' + handler.expr.split(' ')[0] + ' != null',
  );
  check(
    'a handler for an error that is not there is refused',
    (await post2('/api/edit', { nodeId: handlerNode.id, field: 'onerror', error: 'Nope', value: 'x != null' })).status === 400,
  );
  check(
    'a handler must name its error',
    (await post2('/api/edit', { nodeId: handlerNode.id, field: 'onerror', value: 'x != null' })).status === 400,
  );

  // ---- rules are removed line by line, and the file comes back untouched
  const ruleService = graph.nodes.find((n) => n.kind === 'service' && n.details?.rules?.length);
  const serviceName = ruleService.id.replace(/^svc:/, '');
  const beforeRule = readFileSync(specFile, 'utf8');
  const addedIndex = await post2('/api/add-rule', { serviceName, rule: 'index Task.dueAt' });
  check('a rule can be added', addedIndex.status === 200 && addedIndex.body.ok === true, addedIndex.body.error);
  const droppedNew = await post2('/api/delete-rule', { serviceName, rule: 'index Task.dueAt' });
  check('the rule just added can be removed again', droppedNew.status === 200 && droppedNew.body.removed === 'index Task.dueAt', droppedNew.body.error);
  check('add then remove restores the file byte for byte', readFileSync(specFile, 'utf8') === beforeRule);

  const droppedRule = await post2('/api/delete-rule', { serviceName, rule: ruleService.details.rules[0] });
  const afterRule = readFileSync(specFile, 'utf8');
  check('an existing rule can be removed', droppedRule.status === 200 && droppedRule.body.ok === true, droppedRule.body.error);
  check(
    'removing it drops exactly its own line',
    afterRule === beforeRule.split('\n').filter((line) => line.trim() !== droppedRule.body.removed).join('\n'),
  );
  check('the file still checks clean after the removal', checkClean());
  check(
    'removing a rule that is not there is refused',
    (await post2('/api/delete-rule', { serviceName, rule: 'unique Nope.nope' })).status === 400,
  );
  const putBack = await post2('/api/add-rule', { serviceName, rule: droppedRule.body.removed });
  // add-rule appends at the end of the block, so the line order may differ from
  // the original: what must hold is that the rule is back and the file compiles.
  check(
    'the removed rule can be put back',
    putBack.status === 200 && checkClean() && readFileSync(specFile, 'utf8').includes(droppedRule.body.removed),
  );
} catch (error) {
  check('harness', false, error.message);
} finally {
  child.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
process.exit(failed.length === 0 ? 0 : 1);

function diffLines(a, b) {
  const left = a.split('\n');
  const right = b.split('\n');
  const out = [];
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) out.push(i + 1);
  }
  return out;
}

// Replace the edited line's content instead of dropping it, so a shift in line
// count cannot hide behind a passing comparison. Match the whole clause, not a
// substring: "POST /v1/tasks" is a prefix of "POST /v1/tasks/:id/move".
function normalize(text, route) {
  const target = 'route: "' + route + '"';
  return text
    .split('\n')
    .map((line) => (line.trim() === target ? '<<EDITED>>' : line))
    .join('\n');
}
