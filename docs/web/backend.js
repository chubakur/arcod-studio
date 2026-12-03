// One interface, two places to run it. On a server, every call is a POST that a
// process answers and a file it can write. On GitHub Pages there is no process,
// so the same calls are answered in the tab by static-backend.mjs. The canvas
// does not know which one it is talking to.

export async function createBackend(options = {}) {
  if (typeof window !== 'undefined' && window.ARCOD_STATIC) {
    const { createStaticBackend } = await import('./static-backend.mjs?v=b4eee81c');
    const source = options.source ?? window.ARCOD_SOURCE ?? (await fetchSource(options.spec ?? 'specs/tasks.arc'));
    const backend = createStaticBackend({ source, name: options.name ?? window.ARCOD_NAME ?? 'main.arc' });
    return backend;
  }
  return createServerBackend();
}

async function fetchSource(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error('cannot load ' + path + ' (HTTP ' + res.status + ')');
  return res.text();
}

function createServerBackend() {
  // Every mutation carries the reference layer the canvas is showing: the answer
  // is a whole payload, and a type created in a session with the layer on would
  // otherwise come back into a picture that cannot draw it.
  const post = async (path, body) => {
    const refs = typeof window !== 'undefined' && window.ARCOD_REFS;
    const payload = refs == null ? body : { refs: refs ? 'all' : 'off', ...body };
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json();
  };

  return {
    mode: 'server',
    async load(env, refs) {
      const params = new URLSearchParams();
      if (env && env !== 'all') params.set('env', env);
      if (refs === true) params.set('refs', 'all');
      else if (refs === false) params.set('refs', 'off');
      const url = 'graph.json' + (params.toString() ? '?' + params.toString() : '');
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) {
        let detail = 'HTTP ' + res.status;
        try {
          const body = await res.json();
          if (body && body.error) detail = body.error;
        } catch {
          /* not JSON, keep the status */
        }
        throw new Error(detail);
      }
      return res.json();
    },
    edit: (request) => post('api/edit', request),
    rename: (request) => post('api/rename', request),
    addOp: (request) => post('api/add-op', request),
    deleteOp: (request) => post('api/delete-op', request),
    addExample: (request) => post('api/add-example', request),
    deleteExample: (request) => post('api/delete-example', request),
    editExample: (request) => post('api/edit-example', request),
    addService: (request) => post('api/add-service', request),
    editType: (request) => post('api/edit-type', request),
    addRule: (request) => post('api/add-rule', request),
    deleteRule: (request) => post('api/delete-rule', request),
    editRule: (request) => post('api/edit-rule', request),
    undo: (request) => post('api/undo', request),
    openSample: (request) => post('api/open-sample', request),
    newSpec: (request) => post('api/new-spec', request),
    addType: (request) => post('api/add-type', request),
    addWorkflow: (request) => post('api/add-workflow', request),
  };
}
