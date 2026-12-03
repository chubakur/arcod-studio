// A backend that lives in the tab. The compiler, the projection, the layout and
// the edit splices are all plain ES modules, so the same code the server runs can
// run here: parse, check, project, splice, check again, keep or revert.
//
// What it cannot do is what GitHub Pages cannot do: read impl files, write to
// disk, or run a process. So a check here is a spec-only check, and a save is a
// download.

import { parse } from './vendor/arcod/parser.js?v=b4eee81c';
import { check } from './vendor/arcod/check.js?v=b4eee81c';
import { buildGraph } from '../src/graph.mjs?v=b4eee81c';
import { layoutGraph } from '../src/layout.mjs?v=b4eee81c';
import {
  addOperation,
  addRule,
  addType,
  addWorkflow,
  applyClauseEdit,
  applyOnErrorEdit,
  applyRuleBodyEdit,
  deleteRule,
  addService,
  applyEdit,
  applyTypeEdit,
  deleteOperation,
  deleteBlocks,
  addExample,
  deleteExample,
  examplesCalling,
  renameExample,
  setExampleThen,
  EXPR_FIELDS,
  EXPR_ON_ERROR,
  isEditable,
  renameOperation,
  renameService,
  renameType,
  spliceModule,
} from '../src/edit.mjs?v=b4eee81c';

// W018 says "this operation has no body"; in a browser there are no impl files
// to look at, so it would fire on every templated operation and mean nothing.
const BROWSER_BLIND = new Set(['W018']);

export function createStaticBackend({ source, name = 'main.arc' }) {
  let text = String(source ?? '');
  // One step of memory, like the server's: the text before the last accepted
  // transaction. Not a stack — a stack would be a second source of truth.
  let lastTransaction = null;
  const undoState = () => (lastTransaction ? { available: true, label: lastTransaction.label } : { available: false, label: null });
  let fileName = name;
  // The project a spec in this tab belongs to. A sample opened from disk has
  // none; one created here does, and that is the name its export uses.
  let project = null;
  // What the canvas is currently looking at. An edit answers with a payload, and
  // that payload has to be in the same view the user was in — otherwise saving a
  // clause would silently drop the reference layer.
  let view = { env: 'all', refs: 'auto' };
  const listeners = new Set();

  const currentAst = () => {
    const ast = parse(text, fileName);
    ast.diagnostics = runCheck(ast);
    return ast;
  };

  function runCheck(ast) {
    try {
      return check(ast, { impl: undefined }).filter((diag) => !BROWSER_BLIND.has(diag.code));
    } catch (error) {
      return [
        {
          severity: 'error',
          code: 'A000',
          file: fileName,
          range: { line: 1, col: 1 },
          message: 'the checker failed in the browser: ' + error.message,
        },
      ];
    }
  }

  function payloadFor(env, refs) {
    const ast = currentAst();
    const graph = buildGraph(ast, { types: true, source: text, env: env === 'all' ? undefined : env });
    let useRefs = refs;
    if (refs === 'auto') {
      useRefs = layoutGraph(graph, { refs: false }).edges.filter((edge) => edge.kind !== 'example').length === 0;
    }
    const layout = layoutGraph(graph, { refs: useRefs });
    return {
      generatedAt: new Date().toISOString(),
      spec: fileName,
      env,
      refs: useRefs,
      environments: (ast.environments ?? []).map((e) => e.name),
      module: graph.module,
      nodes: graph.nodes,
      edges: graph.edges,
      groups: graph.groups,
      diagnostics: graph.diagnostics,
      layout: {
        width: layout.width,
        height: layout.height,
        nodes: layout.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.w, h: n.h })),
        groups: layout.groups,
      },
      files: [{ path: fileName, text }],
      // The undo step travels with the picture: the header button reads it.
      undo: undoState(),
    };
  }

  const lookup = (ast, nodeId) => {
    const match = /^(op|job):([^.]+)\.(.+)$/.exec(nodeId ?? '');
    if (!match) return null;
    const service = (ast.services ?? []).find((s) => s.name === match[2]);
    const member = (service?.contract ?? []).find((m) => m.name === match[3]);
    return service && member ? { service, member } : null;
  };

  const lookupExample = (ast, nodeId) => {
    const match = /^example:([^.]+)\.(.+)$/.exec(nodeId ?? '');
    if (!match) return null;
    const service = (ast.services ?? []).find((s) => s.name === match[1]);
    const example = (service?.examples ?? []).find((e) => e.name === match[2]);
    return service && example ? { service, example } : null;
  };

  // The same three-step transaction as the server: splice, check, revert.
  function commit(next, env, extra) {
    const previous = text;
    const previousLabel = extra?.label ?? null;
    let diagnostics;
    try {
      const ast = parse(next, fileName);
      diagnostics = runCheck(ast);
    } catch (error) {
      return {
        status: 422,
        body: { ok: false, reverted: true, error: 'the edit does not parse — ' + error.message },
      };
    }
    const errors = diagnostics.filter((d) => d.severity === 'error');
    if (errors.length > 0) {
      text = previous;
      return {
        status: 422,
        body: {
          ok: false,
          reverted: true,
          error: 'arcod check rejected the change — ' + errors[0].code + ': ' + errors[0].message,
          diagnostics: errors,
        },
      };
    }
    text = next;
    lastTransaction = { previous, label: extra?.label ?? null };
    emit();
    return {
      status: 200,
      body: {
        ok: true,
        changed: true,
        diagnostics,
        payload: payloadFor(env ?? view.env, extra?.refs === 'all' ? true : extra?.refs === 'off' ? false : view.refs),
        ...extra,
      },
    };
  }

  function emit() {
    for (const listener of listeners) listener(text);
  }

  const fail = (message) => ({ status: 400, body: { ok: false, error: message } });

  const raw = {
    mode: 'static',
    // The compiler's template, in the tab: the page cannot run `arcod new`, so it
    // builds the same bytes from the vendored specSource and runs the same check
    // before the text becomes what the canvas is looking at.
    async newProject(request) {
      const { name } = request ?? {};
      let source;
      try {
        const { specSource, isValidName } = await import('./vendor/arcod/new.js?v=b4eee81c');
        const slug = String(name ?? '').trim().toLowerCase();
        if (!isValidName(slug)) {
          return { status: 400, body: { ok: false, error: 'a project name starts with a letter and holds a-z, 0-9, - or _: todo-list' } };
        }
        source = specSource(slug, new Date().toISOString().slice(0, 10));
        fileName = slug + '.arc';
      } catch (error) {
        return { status: 400, body: { ok: false, error: error.message } };
      }
      let ast;
      try {
        ast = parse(source, fileName);
      } catch (error) {
        return { status: 422, body: { ok: false, error: 'the compiler template does not parse: ' + error.message } };
      }
      const errors = runCheck(ast).filter((d) => d.severity === 'error');
      if (errors.length > 0) {
        return { status: 422, body: { ok: false, error: 'the compiler template does not check — ' + errors[0].code + ': ' + errors[0].message } };
      }
      text = source;
      project = fileName.replace(/\.arc$/, '');
      lastTransaction = null;
      emit();
      return {
        status: 201,
        body: {
          ok: true,
          created: project,
          files: ['main.arc', '.gitignore', 'impl/README.md'],
          payload: payloadFor('all', 'auto'),
        },
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load(env, refs) {
      view = { env: env ?? 'all', refs: refs === undefined ? 'auto' : refs };
      return Promise.resolve(payloadFor(view.env, view.refs));
    },
    edit(request) {
      const { nodeId, field, value, env } = request ?? {};
      if (!nodeId || !field) return Promise.resolve(fail('nodeId and field are required'));
      if (!isEditable(field)) return Promise.resolve(fail('field "' + field + '" is not editable yet'));
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const hit = lookup(ast, nodeId);
      if (!hit) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such operation: ' + nodeId } });
      if (field === EXPR_ON_ERROR) {
        const handlers = (hit.member.clauses ?? []).filter((c) => c.kind === 'onerror' && c.error === request.error);
        if (!request.error) return Promise.resolve(fail('which error does this handler belong to?'));
        if (handlers.length === 0) return Promise.resolve(fail('this operation has no "on error ' + request.error + '" clause'));
        if (handlers.length > 1) return Promise.resolve(fail('this operation has ' + handlers.length + ' "on error ' + request.error + '" clauses'));
        let handlerEdit;
        try {
          handlerEdit = applyOnErrorEdit(text, handlers[0], value);
        } catch (error) {
          return Promise.resolve(fail(error.message));
        }
        if (!handlerEdit.changed) {
          return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
        }
        return Promise.resolve(commit(handlerEdit.text, env, { before: handlerEdit.before, after: handlerEdit.after }));
      }

      if (EXPR_FIELDS.includes(field)) {
        const clause = (hit.member.clauses ?? []).find((c) => c.kind === field);
        const total = (hit.member.clauses ?? []).filter((c) => c.kind === field).length;
        if (!clause) return Promise.resolve(fail('this operation has no "' + field + '" clause'));
        if (total > 1) return Promise.resolve(fail('this operation has ' + total + ' "' + field + '" clauses'));
        let clauseEdit;
        try {
          clauseEdit = applyClauseEdit(text, clause, value);
        } catch (error) {
          return Promise.resolve(fail(error.message));
        }
        if (!clauseEdit.changed) {
          return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
        }
        return Promise.resolve(commit(clauseEdit.text, env, { before: clauseEdit.before, after: clauseEdit.after }));
      }
      const opText = text.slice(hit.member.loc.offset, hit.member.loc.end);
      let edited;
      try {
        edited = applyEdit(opText, field, value);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      if (!edited.changed) {
        return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
      }
      const result = commit(spliceModule(text, hit.member.loc, edited.text), env, {
        before: edited.before,
        after: edited.after,
      });
      return Promise.resolve(result);
    },
    rename(request) {
      const { nodeId, name, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const typeNode = /^type:([A-Za-z_][A-Za-z0-9_]*)$/.exec(nodeId ?? '');
      if (typeNode) {
        const decl = (ast.types ?? []).find((t) => t.name === typeNode[1]);
        if (!decl) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such type: ' + typeNode[1] } });
        let typeRename;
        try {
          typeRename = renameType(text, decl, name, ast);
        } catch (error) {
          return Promise.resolve(fail(error.message));
        }
        if (!typeRename.changed) {
          return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
        }
        return Promise.resolve(
          commit(typeRename.text, env, {
            renamed: { from: nodeId, to: 'type:' + typeRename.to, references: typeRename.references },
          }),
        );
      }
      const serviceNode = /^svc:([A-Za-z_][A-Za-z0-9_]*)$/.exec(nodeId ?? '');
      if (serviceNode) {
        const named = (ast.services ?? []).find((s) => s.name === serviceNode[1]);
        if (!named) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such service: ' + serviceNode[1] } });
        let serviceRename;
        try {
          serviceRename = renameService(text, named, name, ast);
        } catch (error) {
          return Promise.resolve(fail(error.message));
        }
        if (!serviceRename.changed) {
          return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
        }
        return Promise.resolve(
          commit(serviceRename.text, env, {
            renamed: { from: nodeId, to: 'svc:' + serviceRename.to, references: serviceRename.references },
          }),
        );
      }
      const exampleHit = lookupExample(ast, nodeId);
      if (exampleHit) {
        let exampleRename;
        try {
          exampleRename = renameExample(text, exampleHit.example, name);
        } catch (error) {
          return Promise.resolve(fail(error.message));
        }
        if (!exampleRename.changed) {
          return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
        }
        return Promise.resolve(
          commit(exampleRename.text, env, {
            renamed: { from: nodeId, to: 'example:' + exampleHit.service.name + '.' + exampleRename.to, references: 0 },
          }),
        );
      }

      const hit = lookup(ast, nodeId);
      if (!hit) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such operation: ' + nodeId } });
      let renamed;
      try {
        renamed = renameOperation(text, hit.service, hit.member, name);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      if (!renamed.changed) {
        return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
      }
      const kind = /^(job|op):/.exec(nodeId)[1];
      const result = commit(renamed.text, env, {
        renamed: { from: nodeId, to: kind + ':' + hit.service.name + '.' + renamed.to },
      });
      return Promise.resolve(result);
    },
    addOp(request) {
      const { serviceName, name, route, returns, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const service = (ast.services ?? []).find((s) => s.name === serviceName);
      if (!service) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such service: ' + serviceName } });
      let addition;
      try {
        addition = addOperation(text, service, { name, route, returns });
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      const result = commit(addition.text, env, { added: addition.added });
      return Promise.resolve(result);
    },
    deleteOp(request) {
      const { nodeId, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const hit = lookup(ast, nodeId);
      if (!hit) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such operation: ' + nodeId } });
      // Same rule as the server: an example that calls the operation is why the
      // check would refuse, so say it before the text changes, and let the caller
      // name the examples it agrees to lose.
      const callers = examplesCalling(hit.service, hit.member.name);
      if (callers.length > 0) {
        const requested = Array.isArray(request?.cascade) ? request.cascade.map(String) : [];
        const leftover = callers.filter((example) => !requested.includes(example.name));
        if (leftover.length > 0) {
          return Promise.resolve({
            status: 409,
            body: {
              ok: false,
              error: leftover.length + ' example' + (leftover.length === 1 ? '' : 's') + ' call ' + hit.member.name + ': ' + leftover.map((e) => e.name).join(', '),
              blockedBy: leftover.map((example) => ({ kind: 'example', name: example.name, line: example.loc?.line ?? null })),
            },
          });
        }
      }
      const approved = callers.filter((example) => (request?.cascade ?? []).map(String).includes(example.name));
      let removal;
      try {
        removal = approved.length > 0
          ? deleteBlocks(text, [hit.member.loc, ...approved.map((e) => e.loc)])
          : deleteOperation(text, hit.member);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      const result = commit(removal.text, env, { removed: nodeId, removedExamples: approved.map((e) => e.name) });
      return Promise.resolve(result);
    },
    addExample(request) {
      const { serviceName, name, op, env } = request ?? {};
      if (!serviceName) return Promise.resolve(fail('serviceName is required'));
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const service = (ast.services ?? []).find((s) => s.name === serviceName);
      if (!service) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such service: ' + serviceName } });
      let addition;
      try {
        addition = addExample(text, service, { name, op });
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      return Promise.resolve(commit(addition.text, env, { added: addition.added }));
    },
    deleteExample(request) {
      const { nodeId, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const hit = lookupExample(ast, nodeId);
      if (!hit) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such example: ' + nodeId } });
      let removal;
      try {
        removal = deleteExample(text, hit.example);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      return Promise.resolve(commit(removal.text, env, { removed: nodeId }));
    },
    editExample(request) {
      const { nodeId, value, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const hit = lookupExample(ast, nodeId);
      if (!hit) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such example: ' + nodeId } });
      let edited;
      try {
        edited = setExampleThen(text, hit.example, value);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      if (!edited.changed) {
        return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
      }
      return Promise.resolve(commit(edited.text, env, { before: edited.before, after: edited.after }));
    },
    addService(request) {
      const { name, route, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      let addition;
      try {
        addition = addService(text, ast, { name, route });
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      const result = commit(addition.text, env, { added: addition.added });
      return Promise.resolve(result);
    },
    editType(request) {
      const { nodeId, value, env } = request ?? {};
      const name = /^type:(.+)$/.exec(nodeId ?? '')?.[1];
      if (!name) return Promise.resolve(fail('unknown type node: ' + nodeId));
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const decl = (ast.types ?? []).find((t) => t.name === name);
      if (!decl) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such type: ' + name } });
      let edited;
      try {
        edited = applyTypeEdit(text, decl, value);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      if (!edited.changed) {
        return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
      }
      return Promise.resolve(commit(edited.text, env, { before: edited.before, after: edited.after }));
    },
    addRule(request) {
      const { serviceName, rule, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const service = (ast.services ?? []).find((s) => s.name === serviceName);
      if (!service) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such service: ' + serviceName } });
      let addition;
      try {
        addition = addRule(text, service, rule);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      return Promise.resolve(commit(addition.text, env, { added: addition.added }));
    },
    deleteRule(request) {
      const { serviceName, rule, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const service = (ast.services ?? []).find((s) => s.name === serviceName);
      if (!service) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such service: ' + serviceName } });
      let removal;
      try {
        removal = deleteRule(text, service, rule);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      return Promise.resolve(commit(removal.text, env, { removed: removal.removed }));
    },
    addType(request) {
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      let addition;
      try {
        addition = addType(text, ast, request?.name, request?.definition);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      return Promise.resolve(commit(addition.text, request?.env, { added: addition.added, label: 'add type ' + request?.name }));
    },
    addWorkflow(request) {
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      let addition;
      try {
        addition = addWorkflow(text, ast, request?.name, request?.schedule);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      return Promise.resolve(commit(addition.text, request?.env, { added: addition.added, label: 'add workflow ' + request?.name }));
    },
    editRule(request) {
      const { serviceName, rule, value, env } = request ?? {};
      let ast;
      try {
        ast = currentAst();
      } catch (error) {
        return Promise.resolve({ status: 500, body: { ok: false, error: 'the spec does not parse: ' + error.message } });
      }
      const service = (ast.services ?? []).find((s) => s.name === serviceName);
      if (!service) return Promise.resolve({ status: 404, body: { ok: false, error: 'no such service: ' + serviceName } });
      const label = (r) => (r.path ? (r.kind ? r.kind + ' ' : '') + r.path : (r.name ?? r.kind));
      const wanted = (service.rules ?? []).filter((r) => label(r) === String(rule ?? '').trim());
      if (wanted.length !== 1) return Promise.resolve(fail('this service has no single rule "' + rule + '"'));
      let edited;
      try {
        edited = applyRuleBodyEdit(text, wanted[0], value);
      } catch (error) {
        return Promise.resolve(fail(error.message));
      }
      if (!edited.changed) {
        return Promise.resolve({ status: 200, body: { ok: true, changed: false, payload: payloadFor(env ?? view.env, view.refs) } });
      }
      return Promise.resolve(commit(edited.text, env, { before: edited.before, after: edited.after }));
    },
    undo(request) {
      if (!lastTransaction) {
        return Promise.resolve({ status: 409, body: { ok: false, error: 'nothing to undo: no edit has been accepted in this session' } });
      }
      const step = lastTransaction;
      lastTransaction = null;
      const result = commit(step.previous, request?.env, { undone: step.label });
      if (!result.body.ok) {
        lastTransaction = step;
      } else {
        // commit() arms a new step (it cannot know it is undoing one); undoing an
        // undo is not an undo, so the slot goes back to empty.
        lastTransaction = null;
        if (result.body.payload) result.body.payload.undo = undoState();
      }
      return Promise.resolve(result);
    },
    setSource(next, nextName) {
      text = String(next ?? '');
      if (nextName) fileName = nextName;
      emit();
      return payloadFor('all', 'auto');
    },
  };

  // The server answers with the body; a fetch caller only ever sees the body. Do
  // the same here so the canvas cannot tell which backend it is talking to.
  const unwrap = (fn) => (request) => Promise.resolve(fn(request)).then((result) => result?.body ?? result);

  const backend = {
    ...raw,
    edit: unwrap(raw.edit),
    rename: unwrap(raw.rename),
    addOp: unwrap(raw.addOp),
    deleteOp: unwrap(raw.deleteOp),
    newProject: unwrap(raw.newProject),
    addExample: unwrap(raw.addExample),
    deleteExample: unwrap(raw.deleteExample),
    editExample: unwrap(raw.editExample),
    addService: unwrap(raw.addService),
    editType: unwrap(raw.editType),
    addRule: unwrap(raw.addRule),
    undo: unwrap(raw.undo),
    addType: unwrap(raw.addType),
    addWorkflow: unwrap(raw.addWorkflow),
    editRule: unwrap(raw.editRule),
    deleteRule: unwrap(raw.deleteRule),
  };
  // A spread copies a getter's value, not the getter: the text has to be read
  // live or the canvas would keep rendering the spec it started with.
  Object.defineProperty(backend, 'text', { get: () => text, enumerable: true });
  Object.defineProperty(backend, 'name', { get: () => fileName, enumerable: true });
  Object.defineProperty(backend, 'project', { get: () => project, enumerable: true });
  return backend;
}
