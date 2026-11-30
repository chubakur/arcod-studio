// Pure string path work: exactly the subset the compiler uses, no fs under it.
export const sep = '/';
export const join = (...parts) => normalize(parts.filter((part) => part != null && part !== '').join('/'));
export const resolve = (...parts) => join(...parts);
export const dirname = (p) => {
  const value = normalize(String(p));
  const cut = value.lastIndexOf('/');
  return cut <= 0 ? (cut === 0 ? '/' : '.') : value.slice(0, cut);
};
export const basename = (p) => {
  const value = normalize(String(p));
  return value.slice(value.lastIndexOf('/') + 1);
};
export const extname = (p) => {
  const base = basename(p);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot);
};
export const isAbsolute = (p) => String(p).startsWith('/');
export const relative = (from, to) => String(to);

function normalize(value) {
  const parts = [];
  for (const piece of String(value).split('/')) {
    if (piece === '' || piece === '.') continue;
    if (piece === '..') parts.pop();
    else parts.push(piece);
  }
  return (String(value).startsWith('/') ? '/' : '') + parts.join('/');
}

export default { sep, join, resolve, dirname, basename, extname, isAbsolute, relative };
