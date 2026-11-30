#!/usr/bin/env node
// arcod-graph: the .arc module -> a graph the canvas can draw.
// The compiler owns the AST; this tool owns nothing but the projection, so a
// spec edited in VS Code shows up here on the next run with no import step.

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph } from '../src/graph.mjs';
import { layoutGraph } from '../src/layout.mjs';
import { renderSvg } from '../src/svg.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `arcod-graph — draw an .arc spec

  arcod-graph <spec.arc | dir> [options]

Options
  --out <file>      write the graph JSON (default: graph.json)
  --svg <file>      write a standalone SVG of the same layout
  --serve [port]    serve the viewer on http://localhost:<port> (default 8177)
  --stdout          print the graph JSON instead of writing it
  --check           pass --check to the compiler (default: on)

The arcod binary is found next to this repo (../arcod/bin/arcod.mjs), through
ARCOD_BIN, or on PATH.
`;

const argv = process.argv.slice(2);
const flags = { out: 'graph.json', svg: null, serve: null, stdout: false, check: true };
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

const graph = buildGraph(ast, { types: true });
const layout = layoutGraph(graph);
const fileText = (() => {
  try {
    return readFileSync(ast.file, 'utf8');
  } catch {
    try {
      return readFileSync(resolve(spec, 'main.arc'), 'utf8');
    } catch {
      return '';
    }
  }
})();

const payload = {
  generatedAt: new Date().toISOString(),
  spec: resolve(ast.file ?? spec),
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
  files: [{ path: resolve(ast.file ?? spec), text: fileText }],
};

if (flags.stdout) {
  process.stdout.write(JSON.stringify(payload, null, 2));
} else {
  const outPath = resolve(flags.out);
  writeFileSync(outPath, JSON.stringify(payload, null, 2));
  const counts = countBy(graph.nodes, 'kind');
  console.error(
    `arcod-graph: ${graph.module.name} · ${graph.nodes.length} nodes · ${graph.edges.length} edges · ${graph.diagnostics.length} diagnostics -> ${outPath}`,
  );
  void counts;
}

if (flags.svg) {
  const svg = renderSvg(graph, layout, { background: '#0f1117' });
  writeFileSync(resolve(flags.svg), svg);
  console.error('arcod-graph: svg -> ' + resolve(flags.svg));
}

function countBy(items, key) {
  const out = {};
  for (const item of items) out[item[key]] = (out[item[key]] ?? 0) + 1;
  return out;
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
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/graph.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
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
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('arcod-studio: http://127.0.0.1:' + port + '/');
  });
}
