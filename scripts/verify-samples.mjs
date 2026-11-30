#!/usr/bin/env node
// The graph is only as good as it is on real specs. This runs the projection
// over every demo the compiler ships and every sample in arcod-samples, and
// fails on a crash or an empty canvas — not on a spec that has diagnostics,
// which is the compiler's business, not the viewer's.

import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = join(ROOT, 'bin', 'arcod-graph.mjs');

const roots = [resolve(ROOT, '..', 'arcod', 'examples'), resolve(ROOT, '..', 'arcod-samples')];
const specs = [];
for (const root of roots) {
  if (!existsSync(root)) continue;
  for (const entry of readdirSync(root)) {
    if (entry.startsWith('.')) continue;
    const dir = join(root, entry);
    if (existsSync(join(dir, 'main.arc'))) specs.push(dir);
  }
}

if (specs.length === 0) {
  console.error('no specs found next to this repo');
  process.exit(1);
}

let failed = 0;
let totalNodes = 0;
let totalEdges = 0;
const rows = [];

for (const spec of specs) {
  const run = spawnSync(process.execPath, [CLI, spec, '--stdout', '--no-check'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.status !== 0) {
    failed += 1;
    rows.push([spec, 'FAIL', (run.stderr || '').trim().split('\n')[0].slice(0, 90)]);
    continue;
  }
  let graph;
  try {
    graph = JSON.parse(run.stdout);
  } catch (error) {
    failed += 1;
    rows.push([spec, 'FAIL', 'not JSON: ' + error.message]);
    continue;
  }
  totalNodes += graph.nodes.length;
  totalEdges += graph.edges.length;
  if (graph.nodes.length === 0) {
    failed += 1;
    rows.push([spec, 'EMPTY', '']);
    continue;
  }
  rows.push([spec, `${graph.nodes.length}n ${graph.edges.length}e`, '']);
}

const width = Math.max(...rows.map((r) => r[0].length));
for (const [spec, status, note] of rows) {
  const short = spec.replace(/(.*\/)([^/]+\/[^/]+)$/, '…/$2');
  console.log(short.padEnd(Math.min(width, 46)) + '  ' + String(status).padEnd(12) + ' ' + note);
}
console.log(`\n${specs.length - failed}/${specs.length} specs · ${totalNodes} nodes · ${totalEdges} edges`);
process.exit(failed > 0 ? 1 : 0);
