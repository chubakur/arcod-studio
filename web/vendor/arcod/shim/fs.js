// The browser has no file system. Reads throw — and say why — instead of
// returning empty strings that would turn "impl missing" into a clean report.
const unavailable = (name) => () => {
  throw new Error('node:fs ' + name + '() is not available in the browser: arcod studio online cannot read files');
};

export const readFileSync = unavailable('readFileSync');
export const readdirSync = () => [];
export const existsSync = () => false;
export const statSync = unavailable('statSync');
export const writeFileSync = unavailable('writeFileSync');
export default { readFileSync, readdirSync, existsSync, statSync, writeFileSync };
