import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHash, decodeSpec, encodeSpec, readHash } from '../web/share.js';

const SPEC = 'module tasks @0.1.0 {\n  meta {\n    owner: "@andrey"\n  }\n}\n';

test('a spec survives the round trip through a link', async () => {
  const payload = await encodeSpec(SPEC);
  assert.equal(await decodeSpec(payload), SPEC);
});

test('the encoding is url-safe and squeezes a real spec', async () => {
  const big = SPEC.repeat(80);
  const payload = await encodeSpec(big);
  assert.match(payload, /^[0-9a-zA-Zz_-]+$/);
  assert.ok(payload.length < big.length / 4, 'deflate should beat the text by a lot');
  assert.equal(await decodeSpec(payload), big);
});

test('non-ascii survives too', async () => {
  const text = '// Привет, arcod — 42°\ntype Значение = string\n';
  const payload = await encodeSpec(text);
  assert.equal(await decodeSpec(payload), text);
});

test('a payload from another version is refused instead of guessed', async () => {
  await assert.rejects(() => decodeSpec('9zAAAA'), /another version/);
  await assert.rejects(() => decodeSpec(''), /empty payload/);
});

test('the fragment carries text and selection together', () => {
  const hash = buildHash({ spec: '1zAAA', node: 'op:Board.create' });
  const params = readHash(hash);
  assert.equal(params.get('s'), '1zAAA');
  assert.equal(params.get('n'), 'op:Board.create');
  assert.equal(readHash('#n=op:Board.list').get('n'), 'op:Board.list');
  assert.equal(readHash('').get('s'), null);
});
