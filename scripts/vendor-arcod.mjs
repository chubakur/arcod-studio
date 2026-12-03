#!/usr/bin/env node
// The compiler in the browser: copy the parts of arcod a browser can run, and
// nothing else. `parser` and `check` are pure JS once compiled; the modules they
// touch that are not (fs, crypto, child_process) get a shim that keeps the import
// graph resolvable and throws only if a caller actually needs the operating
// system. Import scanning is plain string work on purpose: no regex escaping.

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ARCOD = process.env.ARCOD_DIR ? resolve(process.env.ARCOD_DIR) : resolve(ROOT, '..', 'arcod');
const DIST = join(ARCOD, 'dist');
const OUT = join(ROOT, 'web', 'vendor', 'arcod');

// new.js is the scaffold: specSource is pure, so the page can create a project
// with the compiler's own template instead of one of its own. Its fs/path
// imports are shimmed like everywhere else — only scaffold() would touch them.
const ENTRIES = ['parser.js', 'check.js', 'fmt.js', 'new.js'];

if (!existsSync(join(DIST, 'parser.js'))) {
  console.error('no compiled compiler at ' + DIST + ' - run "npm run build" in ' + ARCOD);
  process.exit(2);
}

// ---- the static import closure, resolved against the importing file
const seen = new Map();
const queue = [...ENTRIES];
while (queue.length) {
  const file = queue.pop();
  if (seen.has(file)) continue;
  const text = readFileSync(join(DIST, file), 'utf8');
  seen.set(file, text);
  const base = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
  for (const piece of text.split("from '").slice(1)) {
    const spec = piece.slice(0, piece.indexOf("'"));
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    // '../migrate.js' from inside emit/ must land on 'migrate.js', not on
    // 'emit//migrate.js': resolve the relative path properly.
    queue.push(posix.normalize(posix.join(base || '.', spec)));
  }
}

const SHIM = {
  'node:fs': 'fs.js',
  'node:fs/promises': 'fs-promises.js',
  'node:path': 'path.js',
  'node:crypto': 'crypto.js',
  'node:child_process': 'child_process.js',
  'node:os': 'os.js',
  'node:http': 'http.js',
  'node:net': 'net.js',
  'node:dns': 'dns.js',
  'node:async_hooks': 'async_hooks.js',
};

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'shim'), { recursive: true });
// The shims are hand-written (a real sha256, honest throws), not generated.
cpSync(join(HERE, 'shims'), join(OUT, 'shim'), { recursive: true });

let rewritten = 0;
let bytes = 0;
for (const [file, text] of seen) {
  const depth = file.split('/').length - 1;
  let next = text;
  for (const [spec, shim] of Object.entries(SHIM)) {
    const rel = (depth ? '../'.repeat(depth) : './') + 'shim/' + shim;
    next = next.split("'" + spec + "'").join("'" + rel + "'");
  }
  if (next !== text) rewritten += 1;
  bytes += next.length;
  const target = join(OUT, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, next);
}

const stamp = {
  builtAt: new Date().toISOString(),
  source: ARCOD,
  modules: seen.size,
  entries: ENTRIES,
};
writeFileSync(join(OUT, 'stamp.json'), JSON.stringify(stamp, null, 2) + '\n');

console.log(
  'vendored ' + seen.size + ' modules (' + Math.round(bytes / 1024) + ' kB), ' + rewritten + ' rewritten -> ' + OUT,
);
