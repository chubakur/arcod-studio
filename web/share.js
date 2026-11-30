// A link that carries the spec. The page has no server to ask "what did you
// mean", so the meaning has to be in the fragment: deflate the text, base64url
// it, put it after '#'. The fragment never leaves the browser — it is not sent
// in the request, which is also why it can hold a whole module.

const VERSION = '1';
const DEFLATED = 'z';
const PLAIN = 'b';

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pipe(bytes, stream) {
  const body = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export async function encodeSpec(text) {
  const bytes = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'function') {
    try {
      const squeezed = await pipe(bytes, new CompressionStream('deflate-raw'));
      return VERSION + DEFLATED + toBase64Url(squeezed);
    } catch {
      /* fall through to the plain form */
    }
  }
  return VERSION + PLAIN + toBase64Url(bytes);
}

export async function decodeSpec(payload) {
  if (!payload) throw new Error('empty payload');
  const version = payload[0];
  if (version !== VERSION) throw new Error('this link was made by another version of the studio');
  const mode = payload[1];
  const bytes = fromBase64Url(payload.slice(2));
  if (mode === PLAIN) return new TextDecoder().decode(bytes);
  if (mode !== DEFLATED) throw new Error('unknown encoding "' + mode + '"');
  const plain = await pipe(bytes, new DecompressionStream('deflate-raw'));
  return new TextDecoder().decode(plain);
}

// ['#v=1&s=...&n=op:X.y'] -> params, without trusting anything in them.
export function readHash(hash) {
  return new URLSearchParams(String(hash ?? '').replace(/^#/, ''));
}

export function buildHash({ spec, node }) {
  const params = new URLSearchParams();
  if (spec) params.set('s', spec);
  if (node) params.set('n', node);
  return '#' + params.toString();
}
