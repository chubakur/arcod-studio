const unavailable = (module, name) => () => {
  throw new Error(module + ' ' + name + '() is not available in the browser');
};

export const spawnSync = unavailable('child_process', 'spawnSync');
export const spawn = unavailable('child_process', 'spawn');
