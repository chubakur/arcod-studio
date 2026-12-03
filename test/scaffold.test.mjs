import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectFiles, projectName } from '../src/scaffold.mjs';
import { crc32, zipStore } from '../src/zip.mjs';
import { specSource } from '../web/vendor/arcod/new.js';
import { parse } from '../web/vendor/arcod/parser.js';
import { check } from '../web/vendor/arcod/check.js';

const AUX = { gitignore: 'node_modules/\n', implReadme: '# bodies\n' };
const today = '2026-12-03';

const errors = (ast) => check(ast, { impl: undefined }).filter((d) => d.severity === 'error');

test('the template the page creates is the compiler template, and it checks', () => {
  assert.equal(specSource('todo-list', today), specSource(projectName('todo-list'), today));
  const ast = parse(specSource('todo-list', today), 'todo-list.arc');
  assert.deepEqual(errors(ast), []);
  assert.equal(ast.name, 'todo_list');
});

test('a project is a directory with the three files arcod new writes', () => {
  const files = projectFiles({ name: 'Todo-List', since: today, gitignore: AUX.gitignore, implReadme: AUX.implReadme });
  assert.deepEqual(files.map((f) => f.path), ['todo-list/main.arc', 'todo-list/.gitignore', 'todo-list/impl/README.md']);
  assert.equal(files[1].text, AUX.gitignore);
  assert.equal(files[2].text, AUX.implReadme);
});

test('an export carries the edited text, not a fresh template', () => {
  const edited = specSource('todo-list', today).replace('-> string', '-> string?');
  const files = projectFiles({ name: 'todo-list', since: today, spec: edited, ...AUX });
  assert.equal(files[0].text, edited);
});

test('a name that is a path is refused', () => {
  assert.throws(() => projectName('../etc'), /starts with a letter/);
  assert.throws(() => projectName('Todo List'), /starts with a letter/);
  assert.throws(() => projectName(''), /starts with a letter/);
});

test('the zip is a zip: signatures, entries, and the bytes come back', () => {
  const files = projectFiles({ name: 'todo-list', since: today, gitignore: AUX.gitignore, implReadme: AUX.implReadme });
  const bytes = zipStore(files, { date: new Date('2026-12-03T10:00:00') });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50, 'local file header');
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, 'end of central directory');
  assert.equal(view.getUint16(eocd + 10, true), files.length, 'entry count');

  // crc of the first entry equals the crc of its text
  const crc = view.getUint32(14, true);
  assert.equal(crc, crc32(new TextEncoder().encode(files[0].text)));

  // And a real unzip agrees, when the system has one.
  if (existsSync('/usr/bin/unzip')) {
    const dir = mkdtempSync(join(tmpdir(), 'arcod-zip-'));
    try {
      const file = join(dir, 'p.zip');
      writeFileSync(file, bytes);
      const out = execFileSync('unzip', ['-t', file], { encoding: 'utf8' });
      assert.match(out, /No errors detected/);
      const text = execFileSync('unzip', ['-p', file, 'todo-list/main.arc'], { encoding: 'utf8' });
      assert.equal(text, files[0].text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
