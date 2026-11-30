export class AsyncLocalStorage {
  run(_store, fn) {
    return fn();
  }
  getStore() {
    return undefined;
  }
}
export default { AsyncLocalStorage };
