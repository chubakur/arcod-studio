#!/usr/bin/env node
// The edit loop is a transaction, and a transaction needs an end-to-end check:
// a real server, a real file, a real `arcod check`. Unit tests prove the splice;
// this proves nothing reaches disk that the compiler has not accepted.

import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
