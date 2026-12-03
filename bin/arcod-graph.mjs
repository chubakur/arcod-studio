#!/usr/bin/env node
// arcod-graph: the .arc module -> a graph the canvas can draw.
// The compiler owns the AST; this tool owns nothing but the projection, so a
// spec edited in VS Code shows up here on the next run with no import step.

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { watch } from 'node:fs';
import { existsSync, readdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph } from '../src/graph.mjs';
import { layoutGraph } from '../src/layout.mjs';
import { renderSvg } from '../src/svg.mjs';
import {
  addOperation,
  addRule,
  addType,
  addWorkflow,
  applyClauseEdit,
  applyOnErrorEdit,
  applyRuleBodyEdit,
  deleteRule,
  addService,
  applyTypeEdit,
  applyEdit,
  deleteOperation,
  deleteBlocks,
  addExample,
  deleteExample,
  examplesCalling,
  renameExample,
  setExampleThen,
  EXPR_FIELDS,
  EXPR_ON_ERROR,
  isEditable,
  renameOperation,
  renameService,
  renameType,
  spliceModule,
} from '../src/edit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `arcod-graph — draw an .arc spec

  arcod-graph <spec.arc | dir> [options]

Options
  --out <file>      write the graph JSON (default: graph.json)
  --svg <file>      write a standalone SVG of the same layout
  --serve [port]    serve the viewer on http://localhost:<port> (default 8177)
  --env <name>      project one environment's providers (default: all)
  --watch           with --serve: re-read the spec when the file changes
  --samples <dir>   with --serve: offer the specs in this directory in the header
  --refs            also draw capabilities, providers and types (default: off)
  --stdout          print the graph JSON instead of writing it
  --check           pass --check to the compiler (default: on)

The arcod binary is found next to this repo (../arcod/bin/arcod.mjs), through
ARCOD_BIN, or on PATH.
`;

const argv = process.argv.slice(2);
const flags = { out: 'graph.json', svg: null, serve: null, stdout: false, check: true, env: 'all', refs: 'auto', watch: false, samples: null };
let spec = null;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '-h' || arg === '--help') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === '--out') {
    flags.out = argv[++i];
  } else if (arg.startsWith('--out=')) {
    flags.out = arg.slice(6);
  } else if (arg === '--svg') {
    flags.svg = argv[++i];
  } else if (arg.startsWith('--svg=')) {
    flags.svg = arg.slice(6);
  } else if (arg === '--serve') {
    const next = argv[i + 1];
    if (next && /^\d+$/.test(next)) {
      flags.serve = Number(next);
      i += 1;
    } else {
      flags.serve = 8177;
    }
  } else if (arg.startsWith('--serve=')) {
    flags.serve = Number(arg.slice(8)) || 8177;
  } else if (arg === '--env') {
    flags.env = argv[++i];
  } else if (arg.startsWith('--env=')) {
    flags.env = arg.slice(6);
  } else if (arg === '--samples') {
    flags.samples = argv[++i];
  } else if (arg.startsWith('--samples=')) {
    flags.samples = arg.slice(10);
  } else if (arg === '--watch') {
    flags.watch = true;
  } else if (arg === '--refs') {
    flags.refs = true;
  } else if (arg === '--stdout') {
    flags.stdout = true;
  } else if (arg === '--no-check') {
    flags.check = false;
  } else if (arg.startsWith('-')) {
    fail('unknown flag: ' + arg);
  } else if (!spec) {
    spec = arg;
  } else {
    fail('one spec at a time (got "' + spec + '" and "' + arg + '")');
  }
}

function fail(message) {
  console.error('arcod-graph: ' + message);
  console.error('run "arcod-graph --help" for usage');
  process.exit(2);
}

if (!spec) {
  console.error(USAGE);
  process.exit(2);
}

// ---------------------------------------------------------------- the compiler
function resolveArcod() {
  const candidates = [
    process.env.ARCOD_BIN,
    join(ROOT, '..', 'arcod', 'bin', 'arcod.mjs'),
    join(ROOT, 'node_modules', 'arcod', 'bin', 'arcod.mjs'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'arcod';
}

const arcodBin = resolveArcod();
const astArgs = ['ast', spec, '--json'];
if (flags.check) astArgs.push('--check');
const run = arcodBin.endsWith('.mjs')
  ? spawnSync(process.execPath, [arcodBin, ...astArgs], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  : spawnSync(arcodBin, astArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

if (run.error) {
  fail('cannot run the compiler (' + arcodBin + '): ' + run.error.message);
}
if (!run.stdout || !run.stdout.trim().startsWith('{')) {
  // A parse error prints a located message on stderr and no AST at all: pass it
  // through unchanged instead of inventing an empty graph.
  const message = (run.stderr || run.stdout || '').trim();
  console.error(message || 'compiler produced no AST');
  process.exit(run.status ?? 1);
}

let ast;
try {
  ast = JSON.parse(run.stdout);
} catch (error) {
  fail('compiler output is not JSON: ' + error.message);
}

// `ast.file` is whatever the compiler wrote: sometimes absolute, sometimes
// relative to the spec directory. Resolve it once so the source pane and the
// header never point at a path that does not exist.
function resolveSpecPath(current) {
  const file = current.file ?? '';
  if (file && isAbsolute(file) && existsSync(file)) return file;
  if (file) {
    const inside = join(resolve(spec), file);
    if (existsSync(inside)) return inside;
    const beside = join(dirname(resolve(spec)), file);
    if (existsSync(beside)) return beside;
  }
  return resolve(spec);
}

let specPath = resolveSpecPath(ast);

let environments = (ast.environments ?? []).map((env) => env.name);
if (flags.env !== 'all' && !environments.includes(flags.env)) {
  fail(
    'no environment "' +
      flags.env +
      '" in this module' +
      (environments.length ? ' (have: ' + environments.join(', ') + ')' : ' (the module declares none)'),
  );
}

// The text behind the AST. It is re-read after every accepted edit: the source
// excerpt in the inspector and the projection that swallows invariant bodies
// both read it, and a stale copy would show the file before the edit.
// Bumped whenever the spec is re-read from disk, by an edit or by the watcher.
let version = 0;

// A directory of specs, each one a subdirectory with a main.arc. The picker is a
// reader of that layout, not a second index: nothing is cached, nothing is
// assumed, and a directory that is not a spec simply does not appear.
function sampleList() {
  if (!flags.samples) return null;
  try {
    const root = resolve(flags.samples);
    return readdirSync(root)
      .filter((name) => existsSync(join(root, name, 'main.arc')))
      .sort()
      .map((name) => ({ id: name, name }));
  } catch {
    return [];
  }
}

function sampleId() {
  if (!flags.samples) return null;
  const root = resolve(flags.samples);
  const parent = dirname(specPath);
  return parent.startsWith(root + sep) ? parent.slice(root.length + 1) : null;
}

// Switching specs keeps one process: the same edit loop, the same file gate, just
// a different directory. Everything derived from the AST is recomputed here.
function openSample(id) {
  if (!flags.samples) throw new Error('this server was started without --samples');
  const root = resolve(flags.samples);
  const dir = join(root, String(id ?? ''));
  if (!dir.startsWith(root + sep) || !existsSync(join(dir, 'main.arc'))) {
    throw new Error('no such sample: ' + id);
  }
  spec = dir;
  ast = compileAst();
  specPath = resolveSpecPath(ast);
  environments = (ast.environments ?? []).map((env) => env.name);
  fileText = readFileSync(specPath, 'utf8');
  version += 1;
  cache.clear();
}

let fileText = (() => {
  try {
    return readFileSync(specPath, 'utf8');
  } catch {
    return '';
  }
})();

// The same projection and layout serve the one-shot export and every request of
// --serve, so the picture cannot differ between the two.
function makePayload(env, refs) {
  const graph = buildGraph(ast, { types: true, source: fileText, env: env === 'all' ? undefined : env });
  // Auto: a module whose only structure is references (no calls, no saga steps)
  // would draw as a handful of unconnected boxes with the layer off. If there is
  // no flow to show, show the references instead of an empty picture.
  let useRefs = refs;
  // "No flow to look at" is about the deploy story, not about tests: an example
  // wire alone is not a reason to hide the reference layer.
  if (refs === 'auto') {
    useRefs = layoutGraph(graph, { refs: false }).edges.filter((edge) => edge.kind !== 'example').length === 0;
  }
  const layout = layoutGraph(graph, { refs: useRefs });
  return {
    generatedAt: new Date().toISOString(),
    spec: specPath,
    env,
    refs: useRefs,
    environments,
    module: graph.module,
    nodes: graph.nodes,
    edges: graph.edges,
    groups: graph.groups,
    diagnostics: graph.diagnostics,
    layout: {
      width: layout.width,
      height: layout.height,
      nodes: layout.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.w, h: n.h })),
      groups: layout.groups,
    },
    // The watch flag and a version: the page polls only when the server says
    // somebody else may be writing the file, and redraws only on a real change.
    watch: flags.watch,
    version: version,
    sample: sampleId(),
    samples: sampleList(),
    files: [{ path: specPath, text: fileText }],
  };
}

// One step of memory, not a history: the bytes before the last accepted
// transaction and a line describing it. A stack that grows would be a second
// source of truth — and the point of this tool is that there is only one.
let lastTransaction = null;

const cache = new Map();
const payloadFor = (env, refs = flags.refs) => {
  const key = env + '|' + String(refs);
  if (!cache.has(key)) cache.set(key, makePayload(env, refs));
  // The undo step is part of the picture, not a side channel: the header button
  // has to know whether it can do anything, and what it would undo.
  return { ...cache.get(key), undo: undoState() };
};

const payload = payloadFor(flags.env);

if (flags.stdout) {
  process.stdout.write(JSON.stringify(payload, null, 2));
} else {
  const outPath = resolve(flags.out);
  writeFileSync(outPath, JSON.stringify(payload, null, 2));
  console.error('arcod-graph: ' + graphLabel(payload) + ' -> ' + outPath);
}

if (flags.svg) {
  const graph = buildGraph(ast, { types: true, source: fileText, env: flags.env === 'all' ? undefined : flags.env });
  const refs = payload.refs === true;
  const svg = renderSvg(graph, layoutGraph(graph, { refs }), { background: '#0f1117', refs });
  writeFileSync(resolve(flags.svg), svg);
  console.error('arcod-graph: svg -> ' + resolve(flags.svg));
}

function graphLabel(current) {
  const parts = [
    current.module.name,
    current.env === 'all' ? null : 'env ' + current.env,
    current.nodes.length + ' nodes',
    current.edges.length + ' edges',
    current.diagnostics.length + ' diagnostics',
  ].filter(Boolean);
  return parts.join(' · ');
}

// --------------------------------------------------------------------- editing
// An edit is a three-step transaction: replace one clause range, let the
// compiler judge it, and put the old bytes back if it complains. Nothing is
// committed to disk that `arcod check` has not accepted.
function compileAst() {
  const args = ['ast', spec, '--json'];
  const result = spawnSync(process.execPath, [arcodBin, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error('cannot run the compiler: ' + result.error.message);
  if (!result.stdout || !result.stdout.trim().startsWith('{')) {
    throw new Error((result.stderr || result.stdout || 'compiler produced no AST').trim());
  }
  const parsed = JSON.parse(result.stdout);
  // A parse error still prints JSON: {"error":"parse failed","diagnostics":[...]}.
  // Treating that envelope as an AST would hand an empty module to the canvas.
  if (parsed.error) {
    const first = Array.isArray(parsed.diagnostics) ? parsed.diagnostics[0] : null;
    throw new Error(parsed.error + (first ? ': ' + first.message : ''));
  }
  return parsed;
}

function runCheck() {
  const result = spawnSync(process.execPath, [arcodBin, 'check', spec, '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const text = (result.stdout || '').trim();
  if (!text) {
    return [{ severity: 'error', code: 'A000', file: specPath, range: { line: 1, col: 1 }, message: (result.stderr || 'check produced no report').trim() }];
  }
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    // Parse failure: the report is an object, not a list. Missing this shape
    // would make a broken file look clean and let it stay on disk.
    if (Array.isArray(parsed.diagnostics)) return parsed.diagnostics;
    if (parsed.error) {
      return [{ severity: 'error', code: 'parse', file: specPath, range: { line: 1, col: 1 }, message: parsed.error }];
    }
    return [];
  } catch {
    return [{ severity: 'error', code: 'A000', file: specPath, range: { line: 1, col: 1 }, message: text.slice(0, 400) }];
  }
}

function writeAtomic(file, text) {
  const tmp = file + '.studio-' + process.pid + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function parseNodeId(nodeId) {
  const typed = /^(svc|type):([A-Za-z_][A-Za-z0-9_]*)$/.exec(nodeId ?? '');
  if (typed) return { kind: typed[1], service: typed[2], name: null };
  const match = /^(op|job|example):([^.]+)\.(.+)$/.exec(nodeId ?? '');
  return match ? { kind: match[1], service: match[2], name: match[3] } : null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleEdit(request) {
  if (!request || typeof request !== 'object') return { status: 400, body: { ok: false, error: 'body must be JSON' } };
  const { nodeId, field, value, env } = request;
  if (!nodeId || !field) return { status: 400, body: { ok: false, error: 'nodeId and field are required' } };
  if (!isEditable(field)) {
    return { status: 400, body: { ok: false, error: 'field "' + field + '" is not editable yet' } };
  }
  const parsed = parseNodeId(nodeId);
  if (!parsed) return { status: 400, body: { ok: false, error: 'unknown node id: ' + nodeId } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === parsed.service);
  const member = (service?.contract ?? []).find((m) => m.name === parsed.name);
  if (!service || !member) {
    return { status: 404, body: { ok: false, error: 'no such operation: ' + nodeId } };
  }

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');

  // `pre:` and `post:` are expressions with their own range, so they are spliced
  // against the module, not against a slice of the operation.
  if (field === EXPR_ON_ERROR) {
    if (!request.error) return { status: 400, body: { ok: false, error: 'which error does this handler belong to?' } };
    const handlers = (member.clauses ?? []).filter((c) => c.kind === 'onerror' && c.error === request.error);
    if (handlers.length === 0) {
      return { status: 400, body: { ok: false, error: 'this operation has no "on error ' + request.error + '" clause' } };
    }
    if (handlers.length > 1) {
      return { status: 400, body: { ok: false, error: 'this operation has ' + handlers.length + ' "on error ' + request.error + '" clauses — edit them in your editor' } };
    }
    let handlerEdit;
    try {
      handlerEdit = applyOnErrorEdit(source, handlers[0], value);
    } catch (error) {
      return { status: 400, body: { ok: false, error: error.message } };
    }
    const wantedOnErrorEnv = wantedEnv(env);
    if (!handlerEdit.changed) {
      return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedOnErrorEnv) } };
    }
    const handlerResult = commit(source, file, handlerEdit.text, wantedOnErrorEnv, 'on error ' + request.error, refsOf(request));
    if (handlerResult.body.ok) {
      handlerResult.body.before = handlerEdit.before;
      handlerResult.body.after = handlerEdit.after;
    }
    return handlerResult;
  }

  if (EXPR_FIELDS.includes(field)) {
    const clause = (member.clauses ?? []).find((c) => c.kind === field);
    if (!clause) return { status: 400, body: { ok: false, error: 'this operation has no "' + field + '" clause' } };
    const total = (member.clauses ?? []).filter((c) => c.kind === field).length;
    if (total > 1) {
      return { status: 400, body: { ok: false, error: 'this operation has ' + total + ' "' + field + '" clauses — edit them in your editor' } };
    }
    let clauseEdit;
    try {
      clauseEdit = applyClauseEdit(source, clause, value);
    } catch (error) {
      return { status: 400, body: { ok: false, error: error.message } };
    }
    const wantedClause = wantedEnv(env);
    if (!clauseEdit.changed) {
      return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedClause) } };
    }
    const clauseResult = commit(source, file, clauseEdit.text, wantedClause, field + ': ' + clauseEdit.after, refsOf(request));
    if (clauseResult.body.ok) {
      clauseResult.body.before = clauseEdit.before;
      clauseResult.body.after = clauseEdit.after;
    }
    return clauseResult;
  }

  const opText = source.slice(member.loc.offset, member.loc.end);

  let edited;
  try {
    edited = applyEdit(opText, field, value);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }

  const wanted = wantedEnv(env);
  if (!edited.changed) {
    return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wanted) } };
  }

  const result = commit(source, file, spliceModule(source, member.loc, edited.text), wanted, field + ': ' + value, refsOf(request));
  if (result.body.ok) {
    result.body.before = edited.before;
    result.body.after = edited.after;
  }
  return result;
}

// One transaction for every write: put the new bytes in place, ask the compiler,
// put the old bytes back if it says no. No endpoint gets its own idea of when a
// file is good enough to keep.
// The reference layer is a view choice, but the answer to a mutation is a whole
// payload: it has to come back with the layer the canvas is showing.
const refsOf = (request) => (request?.refs === 'all' ? true : request?.refs === 'off' ? false : flags.refs);

function commit(source, file, next, wanted, label, refs = flags.refs) {
  writeAtomic(file, next);
  const diagnostics = runCheck();
  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    writeAtomic(file, source);
    return {
      status: 422,
      body: {
        ok: false,
        reverted: true,
        error: 'arcod check rejected the change — ' + errors[0].code + ': ' + errors[0].message,
        diagnostics: errors,
      },
    };
  }
  try {
    ast = compileAst();
    fileText = next;
    version += 1;
    cache.clear();
  } catch (error) {
    writeAtomic(file, source);
    return {
      status: 422,
      body: { ok: false, reverted: true, error: 'compiler could not re-read the file: ' + error.message },
    };
  }
  lastTransaction = { file, previous: source, label: label ?? null };
  return { status: 200, body: { ok: true, changed: true, diagnostics, payload: payloadFor(wanted, refs), undo: undoState() } };
}

function undoState() {
  return lastTransaction ? { available: true, label: lastTransaction.label } : { available: false, label: null };
}

async function handleUndo(request) {
  if (!lastTransaction) {
    return { status: 409, body: { ok: false, error: 'nothing to undo: no edit has been accepted in this session' } };
  }
  const { file, previous, label } = lastTransaction;
  const current = readFileSync(file, 'utf8');
  writeAtomic(file, previous);
  const diagnostics = runCheck();
  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    // The text as it was does not compile — it was edited by hand in between, or
    // an earlier step of the spec changed under us. Put back what is there and
    // refuse: undoing into a broken file is the opposite of an undo.
    writeAtomic(file, current);
    return { status: 422, body: { ok: false, error: 'the previous text no longer checks — not undoing into it' } };
  }
  lastTransaction = null;
  try {
    ast = compileAst();
    cache.clear();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler could not re-read the file: ' + error.message } };
  }
  return {
    status: 200,
    body: {
      ok: true,
      changed: true,
      undone: label,
      diagnostics,
      payload: payloadFor(wantedEnv(request?.env), refsOf(request)),
      undo: undoState(),
    },
  };
}

async function handleAddOp(request) {
  const { serviceName, name, route, returns, env } = request ?? {};
  if (!serviceName) return { status: 400, body: { ok: false, error: 'serviceName is required' } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === serviceName);
  if (!service) return { status: 404, body: { ok: false, error: 'no such service: ' + serviceName } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let addition;
  try {
    addition = addOperation(source, service, { name, route, returns });
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }

  const result = commit(source, file, addition.text, wantedEnv(env), 'add ' + (request.name ?? 'operation'), refsOf(request));
  if (result.body.ok) result.body.added = addition.added;
  return result;
}

async function handleDeleteOp(request) {
  const parsed = parseNodeId(request?.nodeId);
  if (!parsed) return { status: 400, body: { ok: false, error: 'unknown node id: ' + request?.nodeId } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === parsed.service);
  const member = (service?.contract ?? []).find((m) => m.name === parsed.name);
  if (!service || !member) return { status: 404, body: { ok: false, error: 'no such operation: ' + request.nodeId } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');

  // An example that calls the operation is the usual reason the gate refuses —
  // and a refusal should say so before the file is touched, not after a write
  // and a revert. The names come from the tree; the caller may only remove the
  // ones it was given, so a stray cascade list cannot take out an example the
  // check was happy with.
  const callers = examplesCalling(service, parsed.name);
  if (callers.length > 0) {
    const requested = Array.isArray(request?.cascade) ? request.cascade.map(String) : [];
    const approved = callers.filter((example) => requested.includes(example.name));
    const leftover = callers.filter((example) => !requested.includes(example.name));
    if (leftover.length > 0) {
      return {
        status: 409,
        body: {
          ok: false,
          error:
            leftover.length +
            ' example' +
            (leftover.length === 1 ? '' : 's') +
            ' call ' +
            parsed.name +
            ': ' +
            leftover.map((e) => e.name).join(', '),
          blockedBy: leftover.map((example) => ({
            kind: 'example',
            name: example.name,
            line: example.loc?.line ?? null,
          })),
        },
      };
    }
    if (approved.length > 0) {
      let removalAll;
      try {
        removalAll = deleteBlocks(source, [member.loc, ...approved.map((e) => e.loc)]);
      } catch (error) {
        return { status: 400, body: { ok: false, error: error.message } };
      }
      const result = commit(source, file, removalAll.text, wantedEnv(request?.env), 'delete ' + request.nodeId + ' with ' + approved.length + ' example(s)', refsOf(request));
      if (result.body.ok) {
        result.body.removed = request.nodeId;
        result.body.removedExamples = approved.map((e) => e.name);
      }
      return result;
    }
  }

  let removal;
  try {
    removal = deleteOperation(source, member);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }

  const result = commit(source, file, removal.text, wantedEnv(request?.env), 'delete ' + request.nodeId, refsOf(request));
  if (result.body.ok) result.body.removed = request.nodeId;
  return result;
}

// An example is a declaration like any other: add one, retarget its single
// assertion, delete it. All of it goes through the same commit — a spec that
// does not check never reaches the disk.

async function handleAddExample(request) {
  const { serviceName, name, op, env } = request ?? {};
  if (!serviceName) return { status: 400, body: { ok: false, error: 'serviceName is required' } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === serviceName);
  if (!service) return { status: 404, body: { ok: false, error: 'no such service: ' + serviceName } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let addition;
  try {
    addition = addExample(source, service, { name, op });
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }

  const result = commit(source, file, addition.text, wantedEnv(env), 'add ' + (name ?? 'example'), refsOf(request));
  if (result.body.ok) result.body.added = addition.added;
  return result;
}

function findExample(fresh, nodeId) {
  const parsed = parseNodeId(nodeId);
  if (!parsed || parsed.kind !== 'example') return null;
  const service = (fresh.services ?? []).find((s) => s.name === parsed.service);
  const example = (service?.examples ?? []).find((e) => e.name === parsed.name);
  return service && example ? { service, example, parsed } : null;
}

async function handleDeleteExample(request) {
  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const found = findExample(fresh, request?.nodeId);
  if (!found) return { status: 404, body: { ok: false, error: 'no such example: ' + request?.nodeId } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let removal;
  try {
    removal = deleteExample(source, found.example);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }

  const result = commit(source, file, removal.text, wantedEnv(request?.env), 'delete ' + request.nodeId, refsOf(request));
  if (result.body.ok) result.body.removed = request.nodeId;
  return result;
}

async function handleEditExample(request) {
  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const found = findExample(fresh, request?.nodeId);
  if (!found) return { status: 404, body: { ok: false, error: 'no such example: ' + request?.nodeId } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let edited;
  try {
    edited = setExampleThen(source, found.example, request?.value);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  if (!edited.changed) {
    return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedEnv(request?.env)) } };
  }

  const result = commit(source, file, edited.text, wantedEnv(request?.env), 'then: ' + edited.after, refsOf(request));
  if (result.body.ok) {
    result.body.before = edited.before;
    result.body.after = edited.after;
  }
  return result;
}

// Renaming is still a range edit: the declaration token and every reference to
// it are rewritten together, and the compiler decides whether the result holds.
async function handleRename(request) {
  const parsed = parseNodeId(request?.nodeId);
  if (!parsed) return { status: 400, body: { ok: false, error: 'unknown node id: ' + request?.nodeId } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');

  // A service is named from other services (`call: Reports.prepare`), so its
  // rename is a different splice: the declaration plus every qualified use.
  // A type is a different scope: its declaration and every `named` reference the
  // compiler tagged, plus any rule path that names it.
  if (parsed.kind === 'type') {
    const decl = (fresh.types ?? []).find((t) => t.name === parsed.service);
    if (!decl) return { status: 404, body: { ok: false, error: 'no such type: ' + parsed.service } };
    let typeRename;
    try {
      typeRename = renameType(source, decl, request.name, fresh);
    } catch (error) {
      return { status: 400, body: { ok: false, error: error.message } };
    }
    if (!typeRename.changed) {
      return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedEnv(request?.env)) } };
    }
    const typeResult = commit(source, file, typeRename.text, wantedEnv(request?.env), 'rename type to ' + typeRename.to, refsOf(request));
    if (typeResult.body.ok) {
      typeResult.body.renamed = {
        from: request.nodeId,
        to: 'type:' + typeRename.to,
        references: typeRename.references,
      };
    }
    return typeResult;
  }

  if (parsed.kind === 'svc') {
    const named = (fresh.services ?? []).find((s) => s.name === parsed.service);
    if (!named) return { status: 404, body: { ok: false, error: 'no such service: ' + parsed.service } };
    let serviceRename;
    try {
      serviceRename = renameService(source, named, request.name, fresh);
    } catch (error) {
      return { status: 400, body: { ok: false, error: error.message } };
    }
    if (!serviceRename.changed) {
      return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedEnv(request?.env)) } };
    }
    const serviceResult = commit(source, file, serviceRename.text, wantedEnv(request?.env), 'rename service to ' + serviceRename.to, refsOf(request));
    if (serviceResult.body.ok) {
      serviceResult.body.renamed = {
        from: request.nodeId,
        to: 'svc:' + serviceRename.to,
        references: serviceRename.references,
      };
    }
    return serviceResult;
  }

  if (parsed.kind === 'example') {
    const example = findExample(fresh, request.nodeId);
    if (!example) return { status: 404, body: { ok: false, error: 'no such example: ' + request.nodeId } };
    let exampleRename;
    try {
      exampleRename = renameExample(source, example.example, request.name);
    } catch (error) {
      return { status: 400, body: { ok: false, error: error.message } };
    }
    if (!exampleRename.changed) {
      return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedEnv(request?.env)) } };
    }
    const exampleResult = commit(source, file, exampleRename.text, wantedEnv(request?.env), 'rename example to ' + exampleRename.to, refsOf(request));
    if (exampleResult.body.ok) {
      exampleResult.body.renamed = {
        from: request.nodeId,
        to: 'example:' + parsed.service + '.' + exampleRename.to,
        references: 0,
      };
    }
    return exampleResult;
  }

  const service = (fresh.services ?? []).find((s) => s.name === parsed.service);
  const member = (service?.contract ?? []).find((m) => m.name === parsed.name);
  if (!service || !member) {
    return { status: 404, body: { ok: false, error: 'no such operation: ' + request.nodeId } };
  }

  let renamed;
  try {
    renamed = renameOperation(source, service, member, request.name);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  if (!renamed.changed) {
    return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedEnv(request?.env)) } };
  }

  const result = commit(source, file, renamed.text, wantedEnv(request?.env), 'rename to ' + renamed.to, refsOf(request));
  if (result.body.ok) {
    result.body.renamed = { from: request.nodeId, to: parsed.kind + ':' + parsed.service + '.' + renamed.to };
  }
  return result;
}

async function handleAddService(request) {
  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let addition;
  try {
    addition = addService(source, fresh, { name: request?.name, route: request?.route });
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  const result = commit(source, file, addition.text, wantedEnv(request?.env), 'add service ' + (request?.name ?? ''), refsOf(request));
  if (result.body.ok) result.body.added = addition.added;
  return result;
}

// A type is not an operation: it has no clause lines to splice, but the compiler
// gives the definition its own range, so the same transaction applies.
async function handleEditType(request) {
  const { nodeId, value, env } = request ?? {};
  const name = /^type:(.+)$/.exec(nodeId ?? '')?.[1];
  if (!name) return { status: 400, body: { ok: false, error: 'unknown type node: ' + nodeId } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const decl = (fresh.types ?? []).find((t) => t.name === name);
  if (!decl) return { status: 404, body: { ok: false, error: 'no such type: ' + name } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let edited;
  try {
    edited = applyTypeEdit(source, decl, value);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  const wanted = wantedEnv(env);
  if (!edited.changed) {
    return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wanted) } };
  }
  const result = commit(source, file, edited.text, wanted, 'type ' + (value ?? '').slice(0, 40), refsOf(request));
  if (result.body.ok) {
    result.body.before = edited.before;
    result.body.after = edited.after;
  }
  return result;
}

// A rule is one line inside `rules { }`, so adding one is an insert before the
// block's closing brace — the same shape as adding an operation.
async function handleAddRule(request) {
  const { serviceName, rule, env } = request ?? {};
  if (!serviceName) return { status: 400, body: { ok: false, error: 'serviceName is required' } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === serviceName);
  if (!service) return { status: 404, body: { ok: false, error: 'no such service: ' + serviceName } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let addition;
  try {
    addition = addRule(source, service, rule);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  const result = commit(source, file, addition.text, wantedEnv(env), 'add rule ' + addition.added, refsOf(request));
  if (result.body.ok) result.body.added = addition.added;
  return result;
}

async function handleDeleteRule(request) {
  const { serviceName, rule, env } = request ?? {};
  if (!serviceName) return { status: 400, body: { ok: false, error: 'serviceName is required' } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === serviceName);
  if (!service) return { status: 404, body: { ok: false, error: 'no such service: ' + serviceName } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let removal;
  try {
    removal = deleteRule(source, service, rule);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  const result = commit(source, file, removal.text, wantedEnv(env), 'remove rule ' + removal.removed, refsOf(request));
  if (result.body.ok) result.body.removed = removal.removed;
  return result;
}

// A new spec is the compiler's own template, not one invented here: arcod new
// decides what a fresh module looks like, and this only says where. Refusing an
// existing directory is deliberate — a picker that can overwrite is a picker
// that will.
async function handleNewSpec(request) {
  if (!flags.samples) return { status: 400, body: { ok: false, error: 'this server was started without --samples' } };
  const id = String(request?.id ?? '').trim();
  if (!/^[a-z][a-z0-9-]{0,40}$/i.test(id)) {
    return { status: 400, body: { ok: false, error: 'a spec name is letters, digits and dashes: ' + JSON.stringify(id) } };
  }
  const root = resolve(flags.samples);
  const target = join(root, id);
  if (target !== join(root, id) || !target.startsWith(root + sep)) {
    return { status: 400, body: { ok: false, error: 'no such spec: ' + id } };
  }
  if (existsSync(target)) return { status: 409, body: { ok: false, error: 'a directory named ' + id + ' already exists' } };
  const made = spawnSync(process.execPath, [arcodBin, 'new', id], { cwd: root, encoding: 'utf8' });
  if (made.status !== 0) {
    return { status: 500, body: { ok: false, error: 'arcod new failed: ' + (made.stderr || made.stdout || '').trim().slice(0, 300) } };
  }
  try {
    openSample(id);
  } catch (error) {
    return { status: 500, body: { ok: false, error: error.message } };
  }
  lastTransaction = null;
  return {
    status: 200,
    body: { ok: true, created: id, changed: true, payload: payloadFor(wantedEnv(request?.env), refsOf(request)) },
  };
}

async function handleOpenSample(request) {
  try {
    openSample(request?.id);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  // A switch is not an edit: the undo step belongs to the file it was made in.
  lastTransaction = null;
  return { status: 200, body: { ok: true, changed: true, payload: payloadFor(wantedEnv(request?.env), refsOf(request)) } };
}

async function handleAddType(request) {
  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let addition;
  try {
    addition = addType(source, fresh, request?.name, request?.definition);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  const result = commit(source, file, addition.text, wantedEnv(request?.env), 'add type ' + request?.name, refsOf(request));
  if (result.body.ok) result.body.added = addition.added;
  return result;
}

async function handleAddWorkflow(request) {
  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let addition;
  try {
    addition = addWorkflow(source, fresh, request?.name, request?.schedule);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  const result = commit(source, file, addition.text, wantedEnv(request?.env), 'add workflow ' + request?.name, refsOf(request));
  if (result.body.ok) result.body.added = addition.added;
  return result;
}

async function handleEditRule(request) {
  const { serviceName, rule, value, env } = request ?? {};
  if (!serviceName) return { status: 400, body: { ok: false, error: 'serviceName is required' } };

  let fresh;
  try {
    fresh = compileAst();
  } catch (error) {
    return { status: 500, body: { ok: false, error: 'compiler failed: ' + error.message } };
  }
  const service = (fresh.services ?? []).find((s) => s.name === serviceName);
  if (!service) return { status: 404, body: { ok: false, error: 'no such service: ' + serviceName } };

  const label = (r) => (r.path ? (r.kind ? r.kind + ' ' : '') + r.path : (r.name ?? r.kind));
  const wanted = (service.rules ?? []).filter((r) => label(r) === String(rule ?? '').trim());
  if (wanted.length === 0) return { status: 400, body: { ok: false, error: 'this service has no rule "' + rule + '"' } };
  if (wanted.length > 1) return { status: 400, body: { ok: false, error: 'two rules read as "' + rule + '" — edit them in your editor' } };

  const file = resolveSpecPath(fresh);
  const source = readFileSync(file, 'utf8');
  let edited;
  try {
    edited = applyRuleBodyEdit(source, wanted[0], value);
  } catch (error) {
    return { status: 400, body: { ok: false, error: error.message } };
  }
  if (!edited.changed) {
    return { status: 200, body: { ok: true, changed: false, payload: payloadFor(wantedEnv(env)) } };
  }
  const result = commit(source, file, edited.text, wantedEnv(env), 'edit ' + (rule ?? field), refsOf(request));
  if (result.body.ok) {
    result.body.before = edited.before;
    result.body.after = edited.after;
  }
  return result;
}

function wantedEnv(env) {
  return env && env !== 'all' && environments.includes(env) ? env : 'all';
}

// --------------------------------------------------------------------- serving
if (flags.serve) {
  const port = flags.serve;
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  };
  let editing = Promise.resolve();

  // Watch mode: the file is the source of truth, so a save in an editor is the
  // same event as an edit from the canvas — re-read, re-project, bump the version
  // the page polls. Debounced, because an editor writes more than once.
  if (flags.watch) {
    let pending = null;
    const reread = () => {
      pending = null;
      try {
        const next = readFileSync(specPath, 'utf8');
        if (next === fileText) return;
        const freshAst = compileAst();
        ast = freshAst;
        fileText = next;
        version += 1;
        cache.clear();
        console.log('arcod-studio: re-read ' + specPath + ' (v' + version + ')');
      } catch (error) {
        // A half-written file is not a reason to stop watching: the next save
        // will be complete.
        console.log('arcod-studio: could not re-read: ' + error.message);
      }
    };
    try {
      watch(dirname(specPath), { persistent: false }, (_event, filename) => {
        if (filename && !String(filename).endsWith('.arc')) return;
        clearTimeout(pending);
        pending = setTimeout(reread, 120);
      });
      console.log('arcod-studio: watching ' + dirname(specPath));
    } catch (error) {
      console.log('arcod-studio: could not watch: ' + error.message);
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      // Serialized: two panels saving at once must not interleave two writes on
      // the same file — and every write goes through the same check gate.
      editing = editing.then(async () => {
        let result;
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : null;
          if (url.pathname === '/api/edit') result = await handleEdit(body);
          else if (url.pathname === '/api/add-op') result = await handleAddOp(body);
          else if (url.pathname === '/api/delete-op') result = await handleDeleteOp(body);
          else if (url.pathname === '/api/rename') result = await handleRename(body);
          else if (url.pathname === '/api/add-service') result = await handleAddService(body);
          else if (url.pathname === '/api/edit-type') result = await handleEditType(body);
          else if (url.pathname === '/api/add-rule') result = await handleAddRule(body);
          else if (url.pathname === '/api/delete-rule') result = await handleDeleteRule(body);
          else if (url.pathname === '/api/edit-rule') result = await handleEditRule(body);
          else if (url.pathname === '/api/undo') result = await handleUndo(body);
          else if (url.pathname === '/api/open-sample') result = await handleOpenSample(body);
          else if (url.pathname === '/api/new-spec') result = await handleNewSpec(body);
          else if (url.pathname === '/api/add-example') result = await handleAddExample(body);
          else if (url.pathname === '/api/delete-example') result = await handleDeleteExample(body);
          else if (url.pathname === '/api/edit-example') result = await handleEditExample(body);
          else if (url.pathname === '/api/add-type') result = await handleAddType(body);
          else if (url.pathname === '/api/add-workflow') result = await handleAddWorkflow(body);
          else result = { status: 404, body: { ok: false, error: 'unknown endpoint: ' + url.pathname } };
        } catch (error) {
          result = { status: 400, body: { ok: false, error: error.message } };
        }
        res.writeHead(result.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result.body));
      });
      return;
    }
    if (url.pathname === '/graph.json') {
      // Switching environment is a rebuild of the same AST, not a client-side
      // hide: positions move with the node set, and a hidden provider must not
      // leave a hole where it used to be.
      const env = url.searchParams.get('env') ?? flags.env;
      const refsParam = url.searchParams.get('refs');
      const refs = refsParam == null ? 'auto' : refsParam !== 'off';
      if (env !== 'all' && !environments.includes(env)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'unknown environment: ' + env, environments }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payloadFor(env, refs)));
      return;
    }
    const rel = url.pathname === '/' ? 'web/index.html' : url.pathname.replace(/^\/+/, '');
    const file = resolve(ROOT, rel);
    if (!file.startsWith(ROOT + sep)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('not found: ' + rel);
      return;
    }
    // No caching: this is a development viewer, and a stale app.js after an
    // update looks exactly like a broken click handler.
    res.writeHead(200, {
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store, must-revalidate',
    });
    res.end(readFileSync(file));
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('arcod-studio: http://127.0.0.1:' + port + '/ · ' + graphLabel(payload));
  });
}
