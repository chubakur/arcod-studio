#!/usr/bin/env node
// Build the GitHub Pages site: the same studio, with the compiler inside the
// page. Everything here is static files — the only "server" is the visitor's
// browser, which is the whole point of putting it on Pages.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph } from '../src/graph.mjs';
import { layoutGraph } from '../src/layout.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ARCOD = process.env.ARCOD_DIR ? resolve(process.env.ARCOD_DIR) : resolve(ROOT, '..', 'arcod');
const SAMPLES_DIR = resolve(ROOT, '..', 'arcod-samples');
const OUT = join(ROOT, 'docs');

const SAMPLES = [
  { name: 'tasks', file: join(ARCOD, 'examples', 'tasks', 'main.arc') },
  { name: 'quiz', file: join(ARCOD, 'examples', 'quiz', 'main.arc') },
  { name: 'saga', file: join(ARCOD, 'examples', 'saga', 'main.arc') },
  { name: 'onetimemessage', file: join(ARCOD, 'examples', 'onetimemessage', 'main.arc') },
  { name: 'trip-orchestrator', file: join(SAMPLES_DIR, '060-trip-orchestrator', 'main.arc') },
  { name: 'video-platform', file: join(SAMPLES_DIR, '014-video-platform', 'main.arc') },
].filter((sample) => existsSync(sample.file));

if (SAMPLES.length === 0) {
  console.error('no sample specs found — point ARCOD_DIR at the arcod checkout');
  process.exit(2);
}
if (!existsSync(join(ROOT, 'web', 'vendor', 'arcod', 'parser.js'))) {
  console.error('the browser compiler is not vendored — run scripts/vendor-arcod.mjs first');
  process.exit(2);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'specs'), { recursive: true });

// The page creates a project from the compiler's template, and the two files
// that sit next to main.arc are captured from the CLI itself: run `arcod new`
// once here, keep those bytes, and prove that the vendored specSource()
// reproduces main.arc for the same name and date. A template change in arcod
// fails this build instead of producing a page that scaffolds something else.
{
  const probe = 'studio-probe';
  const tmp = mkdtempSync(join(tmpdir(), 'arcod-scaffold-'));
  try {
    execFileSync(process.execPath, [join(ARCOD, 'bin', 'arcod.mjs'), 'new', probe], { cwd: tmp, stdio: 'pipe' });
    const generated = join(tmp, probe);
    const main = readFileSync(join(generated, 'main.arc'), 'utf8');
    const scaffoldDir = join(OUT, 'scaffold');
    mkdirSync(scaffoldDir, { recursive: true });
    writeFileSync(join(scaffoldDir, 'gitignore.txt'), readFileSync(join(generated, '.gitignore'), 'utf8'));
    writeFileSync(join(scaffoldDir, 'impl-README.md'), readFileSync(join(generated, 'impl', 'README.md'), 'utf8'));
    const since = /since: "([^"]+)"/.exec(main)?.[1] ?? new Date().toISOString().slice(0, 10);
    const { specSource } = await import('../web/vendor/arcod/new.js');
    if (specSource(probe, since) !== main) {
      console.error('the vendored template no longer matches `arcod new` — re-run scripts/vendor-arcod.mjs');
      process.exit(3);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

cpSync(join(ROOT, 'web'), join(OUT, 'web'), { recursive: true });
cpSync(join(ROOT, 'src'), join(OUT, 'src'), { recursive: true });
writeFileSync(join(OUT, '.nojekyll'), '');

const entries = [];
for (const sample of SAMPLES) {
  const target = join(OUT, 'specs', sample.name + '.arc');
  cpSync(sample.file, target);
  entries.push({ name: sample.name, path: 'specs/' + sample.name + '.arc' });
}

const first = SAMPLES[0];
const firstText = readFileSync(first.file, 'utf8');

// The page boots with one spec inlined, so the first paint needs no request and
// a file:// open works too. The rest are one fetch away.
const boot = `<script>
      window.ARCOD_STATIC = true;
      window.ARCOD_NAME = '<NAME>';
      window.ARCOD_SOURCE = <SOURCE>;
      window.ARCOD_SAMPLES = <SAMPLES>;
    </script>`;

// A content stamp on the app script: Pages caches aggressively, and a stale
// app.js after a deploy is indistinguishable from a broken page.
// Every file that ships, not just the entry point: a module imported without a
// stamp is cached for ten minutes by Pages, and a stale static-backend.mjs
// answers with yesterday's project. The stamp goes into the relative imports
// too, so a deploy cannot half-apply.
const shipped = [];
(function collect(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else if (/\.(m?js|css)$/.test(entry.name)) shipped.push(full);
  }
})(join(OUT, 'web'));
(function collectSrc(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectSrc(full);
    else if (/\.m?js$/.test(entry.name)) shipped.push(full);
  }
})(join(OUT, 'src'));

const hash = createHash('sha256');
for (const file of shipped.sort()) hash.update(readFileSync(file));
const stamp = hash.digest('hex').slice(0, 8);

// A relative import gets the stamp; a bare or absolute one is left alone.
const stampImports = (file) => {
  const text = readFileSync(file, 'utf8');
  const next = text
    .replace(/(\bfrom\s+['"])(\.{1,2}\/[^'"?]+)(['"])/g, (_, a, path, c) => a + path + '?v=' + stamp + c)
    .replace(/(\bimport\(\s*['"])(\.{1,2}\/[^'"?]+)(['"]\s*\))/g, (_, a, path, c) => a + path + '?v=' + stamp + c);
  if (next !== text) writeFileSync(file, next);
};
for (const file of shipped) if (/\.m?js$/.test(file)) stampImports(file);

const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8')
  .replace(
    '    <script type="module" src="web/app.js"></script>',
    '    <script>window.ARCOD_STATIC = true;window.ARCOD_NAME=' +
      JSON.stringify(first.name + '.arc') +
      ';window.ARCOD_SOURCE=' +
      JSON.stringify(firstText) +
      ';window.ARCOD_SAMPLES=' +
      JSON.stringify(entries) +
      ';</script>\n    <script type="module" src="web/app.js"></script>',
  )
  .replace('<title>arcod studio</title>', '<title>arcod studio — online</title>')
  // Stamp after the boot script is injected: matching the script tag by its exact
  // src would silently stop matching once a ?v= is added.
  .replace('href="web/style.css"', 'href="web/style.css?v=' + stamp + '"')
  .replace('src="web/app.js"', 'src="web/app.js?v=' + stamp + '"');

writeFileSync(join(OUT, 'index.html'), html);

// A sanity pass with the same code the browser will run: if the site builds but
// the layout throws in the tab, this is where it should have failed instead.
let nodes = 0;
let edges = 0;
for (const sample of SAMPLES) {
  const text = readFileSync(sample.file, 'utf8');
  const { parse } = await import('../web/vendor/arcod/parser.js');
  const { check } = await import('../web/vendor/arcod/check.js');
  const ast = parse(text, sample.name + '.arc');
  const diagnostics = check(ast, {}).filter((d) => d.severity === 'error');
  if (diagnostics.length > 0) {
    console.error(sample.name + ': ' + diagnostics[0].code + ' ' + diagnostics[0].message);
    process.exit(1);
  }
  const graph = buildGraph(ast, { types: true });
  const layout = layoutGraph(graph, { refs: false });
  nodes += graph.nodes.length;
  edges += graph.edges.length;
  if (!Number.isFinite(layout.width) || layout.width <= 0) {
    console.error(sample.name + ': layout produced no width');
    process.exit(1);
  }
}

console.log(
  'site -> ' + OUT + ' · ' + entries.length + ' specs · ' + nodes + ' nodes · ' + edges + ' edges · compiler in the page',
);
