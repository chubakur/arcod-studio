// node:crypto in the browser. createHash is real (sha256 in plain JS): the
// compiler fingerprints impl bodies and migrations with it, and a stub would
// make two different modules hash the same. Everything else that needs a native
// primitive throws rather than pretending.
import { sha256Hex } from './sha256.js?v=2b0fd589';

class Hash {
  constructor(algo) {
    if (String(algo).toLowerCase() !== 'sha256') throw new Error('only sha256 is available in the browser');
    this.chunks = [];
  }
  update(data) {
    this.chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
    return this;
  }
  digest(encoding) {
    const hex = sha256Hex(this.chunks.join(''));
    if (encoding === 'hex' || encoding === undefined) return hex;
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }
}

const unavailable = (name) => () => {
  throw new Error('node:crypto ' + name + '() is not available in the browser');
};

export const createHash = (algo) => new Hash(algo);
export const createHmac = unavailable('createHmac');
export const pbkdf2Sync = unavailable('pbkdf2Sync');
export const scryptSync = unavailable('scryptSync');
export const randomBytes = (size) => crypto.getRandomValues(new Uint8Array(size));
export const randomUUID = () => crypto.randomUUID();
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export default { createHash, createHmac, pbkdf2Sync, scryptSync, randomBytes, randomUUID, timingSafeEqual };
