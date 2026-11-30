const unavailable = (name) => async () => {
  throw new Error('node:fs ' + name + '() is not available in the browser');
};

export const cp = unavailable('cp');
export const mkdir = async () => {};
export const readFile = unavailable('readFile');
export const readdir = async () => [];
export const rename = unavailable('rename');
export const rm = unavailable('rm');
export const writeFile = unavailable('writeFile');
export const stat = unavailable('stat');
export const rmdir = unavailable('rmdir');
