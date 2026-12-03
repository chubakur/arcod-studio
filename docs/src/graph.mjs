import { ruleBody, thenBody } from './edit.mjs?v=2b0fd589';

// AST -> graph model. The .arc text stays the source of truth: this module only
// projects the canonical AST into nodes/edges for the visual canvas. No state of
// its own, no schema to keep in sync — build it again from the AST at any time.

const BUILTIN_TYPES = new Set([
  'string', 'int', 'number', 'bool', 'bytes', 'uuid', 'datetime', 'decimal',
  'json', 'any', 'void', 'null',
]);

const KIND_RANK = {
  ui: 0, service: 1, op: 2, job: 2, saga: 2, workflow: 2, step: 3, example: 3,
  capability: 4, provider: 5, type: 6,
};

export function buildGraph(ast, opts = {}) {
  const includeTypes = opts.types !== false;
  const source = typeof opts.source === 'string' ? opts.source : null;
  // One environment at a time, or all of them: three `redis` providers for
  // dev/prod/test are correct data and a terrible picture.
  const envFilter = opts.env ?? null;
  const nodes = new Map();
  const edges = new Map();
  const groups = new Map();
  const file = ast.file ?? '<input>';
  const declaredTypes = new Set((ast.types ?? []).map((t) => t.name));

  // The canvas must show the expression the author wrote, not a normalised
  // rendering: exprText drops argument names, so `once(read, by: id, else: Gone)`
  // comes back as `once(read, id, Gone)`. Editing that would rewrite the spec.
  // The invariant body as written: the compiler's range for a call stops at the
  // callee, so the line is the source of truth here too.
  const invariantBody = (rule) => {
    if (source) {
      try {
        return ruleBody(source, rule).text;
      } catch {
        /* fall through to the AST rendering */
      }
    }
    return exprText(rule.expr);
  };

  const sourceText = (expr) => {
    const loc = expr?.loc;
    if (source && loc && loc.offset != null && loc.end <= source.length) {
      return source.slice(loc.offset, loc.end);
    }
    return exprText(expr);
  };

  // The assertion as written, for the same reason as an invariant body: the
  // compiler's loc for a binary expression stops at its first primary, so
  // `page.items[0].id == task.id` would come back as `page`.
  const thenText = (example) => {
    if ((example?.then ?? []).length !== 1) return null;
    if (source) {
      try {
        return thenBody(source, example).text;
      } catch {
        /* fall through to the AST rendering */
      }
    }
    return sourceText(example.then[0].expr ?? example.then[0]);
  };

  const addNode = (node) => {
    if (!node?.id) return null;
    const prev = nodes.get(node.id);
    if (prev) {
      // A capability is declared once and used from several services: keep the
      // first node, remember every user so the inspector can list them.
      if (node.usedBy) prev.usedBy = [...new Set([...(prev.usedBy ?? []), ...node.usedBy])];
      return prev;
    }
    nodes.set(node.id, { ...node, file: node.file ?? file });
    return nodes.get(node.id);
  };

  const addEdge = (from, to, kind, label) => {
    if (!from || !to || from === to) return;
    if (!nodes.has(from) || !nodes.has(to)) return;
    const key = `${from}->${to}:${kind}`;
    const prev = edges.get(key);
    if (prev) {
      if (label && !prev.labels.includes(label)) prev.labels.push(label);
      return;
    }
    edges.set(key, { id: key, from, to, kind, labels: label ? [label] : [] });
  };

  const groupOf = (id, kind, name, extra = {}) => {
    if (!groups.has(id)) groups.set(id, { id, kind, name, ...extra });
    return id;
  };

  const typeRefs = (expr, acc = new Set()) => {
    if (!expr || typeof expr !== 'object') return acc;
    switch (expr.kind) {
      case 'named':
        if (expr.name && !BUILTIN_TYPES.has(expr.name) && declaredTypes.has(expr.name)) acc.add(expr.name);
        for (const arg of expr.args ?? []) typeRefs(arg?.value, acc);
        return acc;
      case 'optional':
        return typeRefs(expr.inner, acc);
      case 'union':
        for (const v of expr.variants ?? []) typeRefs(v, acc);
        return acc;
      case 'record':
        for (const f of expr.fields ?? []) typeRefs(f?.type, acc);
        return acc;
      default:
        return acc;
    }
  };

  const addTypeNode = (name) => {
    const id = `type:${name}`;
    const decl = (ast.types ?? []).find((t) => t.name === name);
    const loc = decl?.type?.loc ?? null;
    // The definition is shown and edited as the author wrote it: a reprint from
    // the AST would silently reformat a record every time the inspector opened.
    const definition = loc && source ? source.slice(loc.offset, loc.end) : decl ? typeText(decl.type) : null;
    if (
      !addNode({
        id,
        kind: 'type',
        label: name,
        group: 'types',
        loc: typeLoc(name),
        details: { definition, defOffset: loc?.offset ?? null, defEnd: loc?.end ?? null },
      })
    ) {
      return id;
    }
    return id;
  };

  const typeLoc = (name) => (ast.types ?? []).find((t) => t.name === name)?.loc;

  // ---------------------------------------------------------------- services
  // Two passes per service: every node exists before any edge is added, so a
  // job -> saga edge does not depend on the saga block being written first.
  for (const svc of ast.services ?? []) {
    const gid = `svc:${svc.name}`;
    groupOf(gid, 'service', svc.name, {
      impl: svc.impl,
      external: !!svc.external,
      language: svc.language ?? 'node',
    });
    addNode({
      id: gid,
      kind: 'service',
      label: svc.name,
      sub: [svc.impl, svc.external ? 'external' : null, svc.language && svc.language !== 'node' ? svc.language : null]
        .filter(Boolean)
        .join(' · '),
      group: gid,
      loc: svc.loc,
      details: {
        roles: svc.roles ?? [],
        // A rule reads as the author wrote it: `unique Task.title`, not `unique`.
        rules: (svc.rules ?? []).map((r) => ruleLabel(r)),
        // The body of an invariant is an expression and the body of an atomic is
        // a step list; both are editable as text, so they are projected as text.
        ruleBodies: (svc.rules ?? []).map((r) => ({
          kind: r.kind,
          name: r.name ?? r.path ?? r.kind,
          label: ruleLabel(r),
          body: r.kind === 'atomic' ? (r.steps ?? []).join('; ') : r.kind === 'invariant' ? invariantBody(r) : null,
        })),
        effects: svc.effects?.allow ?? [],
        meta: svc.meta ?? {},
      },
    });

    // alias -> capability node, one node per capability name across the module.
    const aliasCap = new Map();
    for (const use of svc.uses ?? []) {
      const capId = `cap:${use.capability}`;
      const paramText = Object.entries(use.params ?? {})
        .map(([k, v]) => `${k}: ${literalText(v)}`)
        .join(', ');
      addNode({
        id: capId,
        kind: 'capability',
        label: use.capability,
        sub: paramText || 'capability',
        loc: use.loc,
        details: { params: use.params ?? {} },
      });
      aliasCap.set(use.alias, capId);
    }

    const members = (svc.contract ?? []).map((member) => {
      const isJob = member.kind === 'job';
      const clauses = Object.fromEntries((member.clauses ?? []).map((c) => [c.kind, c]));
      const route = clauses.route?.value ?? null;
      return {
        member,
        isJob,
        id: `${isJob ? 'job' : 'op'}:${svc.name}.${member.name}`,
        route,
        effects: clauses.effects?.names ?? [],
        errors: clauses.errors?.names ?? [],
        jobOn: clauses.on?.value ?? null,
        jobSaga: clauses.saga?.value ?? null,
        hasErrors: Boolean(clauses.errors),
        hasEffects: Boolean(clauses.effects),
      };
    });

    for (const info of members) {
      const { member } = info;
      addNode({
        id: info.id,
        kind: info.isJob ? 'job' : 'op',
        label: member.name,
        sub:
          info.route ??
          (info.jobOn ? `on ${info.jobOn}` : info.isJob ? 'job' : member.isPublic ? 'public' : 'internal'),
        group: gid,
        loc: member.loc,
        details: {
          public: !!member.isPublic,
          auth: !!member.auth,
          params: (member.params ?? []).map((p) => `${p.name}: ${typeText(p.type)}`),
          returns: member.returns ? typeText(member.returns) : null,
          route: info.route,
          effects: info.effects,
          errors: info.errors,
          // Which clauses exist at all. A clause can exist and be empty —
          // `errors: none` — and the inspector must still offer it for editing
          // rather than hide the row because the list has no items.
          clauses: {
            route: Boolean(info.route),
            returns: Boolean(member.returns),
            errors: Boolean(info.hasErrors),
            effects: Boolean(info.hasEffects),
          },
          contract: (member.clauses ?? [])
            .filter((c) => ['pre', 'post', 'on', 'onerror'].includes(c.kind))
            .map((c) => clauseText(c)),
          // Expressions are editable when there is exactly one of the clause:
          // two `pre:` lines and "the pre clause" stops being a single thing.
          pre: singleClause(member, 'pre'),
          post: singleClause(member, 'post'),
          preCount: (member.clauses ?? []).filter((c) => c.kind === 'pre').length,
          postCount: (member.clauses ?? []).filter((c) => c.kind === 'post').length,
          // One row per handler, keyed by the error. Two handlers for the same
          // error are not "the handler", so neither is offered for editing.
          onErrors: onErrorRows(member),
        },
      });
    }

    // The service's own tests. They were the invisible half of a spec: the gate
    // refuses a delete because of them, and the canvas showed none of them.
    for (const example of svc.examples ?? []) {
      const calls = calledNames(example);
      addNode({
        id: `example:${svc.name}.${example.name}`,
        kind: 'example',
        label: example.name,
        sub: 'example · ' + (calls.size ? calls.size + (calls.size === 1 ? ' call' : ' calls') : 'no calls'),
        group: gid,
        loc: example.loc,
        details: {
          steps: (example.when ?? []).length,
          assertions: (example.then ?? []).length,
          given: (example.given ?? []).length,
          calls: [...calls],
          // The assertion is shown and edited only when there is exactly one:
          // with two statements "the assertion" is not a single range.
          then: thenText(example),
        },
      });
    }

    for (const saga of svc.sagas ?? []) {
      const sid = `saga:${svc.name}.${saga.name}`;
      addNode({ id: sid, kind: 'saga', label: saga.name, sub: 'saga', group: gid, loc: saga.loc });
      for (const step of saga.steps ?? []) {
        addNode({
          id: `step:${svc.name}.${saga.name}.${step.name}`,
          kind: 'step',
          label: step.name,
          sub:
            [step.call ? `call ${step.call}` : null, step.retry != null ? `retry ${step.retry}` : null]
              .filter(Boolean)
              .join(' · ') || 'step',
          group: gid,
          loc: step.loc,
          details: { call: step.call, compensate: step.compensate, retry: step.retry },
        });
      }
    }

    // ---- edges, now that the whole service exists
    for (const use of svc.uses ?? []) addEdge(gid, aliasCap.get(use.alias), 'uses', use.alias);

    // An example reaches the operations it calls, not the other way round: the
    // arrow is "this test exercises that", which is why it points at the op.
    for (const example of svc.examples ?? []) {
      const from = `example:${svc.name}.${example.name}`;
      for (const name of calledNames(example)) {
        const opId = `op:${svc.name}.${name}`;
        const jobId = `job:${svc.name}.${name}`;
        addEdge(from, nodes.has(opId) ? opId : nodes.has(jobId) ? jobId : null, 'example', 'calls');
      }
    }

    for (const info of members) {
      for (const effect of info.effects) {
        const alias = effect.split('.')[0];
        addEdge(info.id, aliasCap.get(alias) ?? null, 'effect', effect);
      }
      if (info.jobSaga) addEdge(info.id, `saga:${svc.name}.${info.jobSaga}`, 'runs');

      if (includeTypes) {
        for (const param of info.member.params ?? []) {
          for (const t of typeRefs(param.type)) addEdge(info.id, addTypeNode(t), 'type', 'param');
        }
        for (const t of typeRefs(info.member.returns)) addEdge(info.id, addTypeNode(t), 'type', 'result');
      }
    }

    for (const saga of svc.sagas ?? []) {
      let prevStep = `saga:${svc.name}.${saga.name}`;
      for (const step of saga.steps ?? []) {
        const stepId = `step:${svc.name}.${saga.name}.${step.name}`;
        addEdge(prevStep, stepId, 'seq');
        prevStep = stepId;
        if (step.call) {
          const target = step.call.includes('.') ? `op:${step.call}` : `op:${svc.name}.${step.call}`;
          addEdge(stepId, nodes.has(target) ? target : null, 'calls', 'call');
        }
        if (step.compensate) {
          const target = step.compensate.includes('.') ? `op:${step.compensate}` : `op:${svc.name}.${step.compensate}`;
          addEdge(stepId, nodes.has(target) ? target : null, 'compensate', 'compensate');
        }
      }
    }
  }

  // --------------------------------------------------------------- workflows
  for (const wf of ast.workflows ?? []) {
    const gid = `wf:${wf.name}`;
    groupOf(gid, 'workflow', wf.name, { trigger: wf.trigger?.kind ?? null });
    addNode({
      id: gid,
      kind: 'workflow',
      label: wf.name,
      sub: [wf.trigger?.kind, wf.overlap ? `overlap ${wf.overlap}` : null].filter(Boolean).join(' · ') || 'workflow',
      group: gid,
      loc: wf.loc,
      details: {
        trigger: wf.trigger ? `${wf.trigger.kind}(${(wf.trigger.args ?? []).map((a) => literalText(a.value)).join(', ')})` : null,
        overlap: wf.overlap,
        catchup: wf.catchup,
        retry: wf.retry,
        timeout: wf.timeout ? literalText(wf.timeout) : null,
      },
    });
    for (const step of wf.steps ?? []) {
      const stepId = `step:${wf.name}.${step.name}`;
      addNode({
        id: stepId,
        kind: 'step',
        label: step.name,
        sub: step.call ?? 'step',
        group: gid,
        loc: step.loc,
        details: {
          call: step.call,
          needs: step.needs ?? [],
          onFail: step.onFail,
          retry: step.retry,
          effects: step.effects ?? [],
        },
      });
      if (step.call) {
        // A step may call an operation or a single-step job; anything else is a
        // call into a service this module does not own.
        const target = [`op:${step.call}`, `job:${step.call}`].find((id) => nodes.has(id));
        if (target) addEdge(stepId, target, 'calls', 'call');
        else addNode({ id: `op:${step.call}`, kind: 'external', label: step.call, sub: 'external call', loc: step.loc });
      }
    }
    for (const step of wf.steps ?? []) {
      for (const need of step.needs ?? []) {
        const from = `step:${wf.name}.${need}`;
        if (nodes.has(from)) addEdge(from, `step:${wf.name}.${step.name}`, 'needs');
      }
    }
  }

  // -------------------------------------------------------------------- uis
  for (const ui of ast.uis ?? []) {
    const id = `ui:${ui.name}`;
    addNode({
      id,
      kind: 'ui',
      label: ui.name,
      sub: [ui.impl, ui.route, ui.layout].filter(Boolean).join(' · '),
      loc: ui.loc,
      details: {
        uses: ui.uses ?? [],
        theme: ui.theme,
        render: ui.render,
        slides: (ui.slides ?? []).length,
      },
    });
    for (const target of ui.uses ?? []) {
      const opId = [`op:${target}`, `job:${target}`].find((candidate) => nodes.has(candidate));
      if (opId) addEdge(id, opId, 'ui-uses');
    }
  }

  // ---------------------------------------------------- environments/providers
  for (const env of ast.environments ?? []) {
    if (envFilter && env.name !== envFilter) continue;
    for (const bind of env.binds ?? []) {
      const providerId = `prov:${env.name}:${bind.provider}`;
      const args = Object.entries(bind.args ?? {})
        .map(([k, v]) => `${k}=${literalText(v)}`)
        .join(' ');
      addNode({
        id: providerId,
        kind: 'provider',
        label: bind.provider,
        sub: [env.name, args].filter(Boolean).join(' · '),
        loc: bind.loc,
        env: env.name,
        details: { env: env.name, provider: bind.provider, alias: bind.alias, guarantees: bind.guarantees ?? [] },
      });
      // The bind is by alias: resolve it through every service that declared it.
      for (const svc of ast.services ?? []) {
        const use = (svc.uses ?? []).find((u) => u.alias === bind.alias);
        if (use) addEdge(`cap:${use.capability}`, providerId, 'bind', bind.alias);
      }
    }
    if (env.deploy) {
      addNode({
        id: `deploy:${env.name}`,
        kind: 'provider',
        label: env.deploy.provider,
        sub: `${env.name} · deploy`,
        loc: env.deploy.loc,
        env: env.name,
        details: { env: env.name, deploy: env.deploy.provider },
      });
    }
  }

  const graph = {
    module: { name: ast.name, version: ast.version, meta: ast.meta ?? {}, file },
    nodes: [...nodes.values()].map((n) => ({
      ...n,
      labels: undefined,
      details: n.details ?? undefined,
    })),
    edges: [...edges.values()].map((e) => ({ ...e, label: e.labels.join(' / ') })),
    groups: [...groups.values()],
    diagnostics: [],
  };
  attachDiagnostics(graph, ast.diagnostics ?? []);
  return graph;
}

// A diagnostic carries a line range but no node id: hang it on the smallest
// node whose span contains that line, so the canvas can mark the right box.
export function attachDiagnostics(graph, diagnostics) {
  for (const diag of diagnostics) {
    let best = null;
    for (const node of graph.nodes) {
      const loc = node.loc;
      if (!loc) continue;
      if (diag.file && node.file && !sameFile(diag.file, node.file)) continue;
      const { line, endLine } = diag.range ?? {};
      if (line == null) continue;
      if (line < loc.line || line > (loc.endLine ?? loc.line)) continue;
      const span = (loc.endLine ?? loc.line) - loc.line;
      if (!best || span < best.span) best = { node, span };
    }
    if (best) {
      best.node.diagnostics ??= [];
      best.node.diagnostics.push({ code: diag.code, severity: diag.severity, message: diag.message });
    }
    graph.diagnostics.push({
      ...diag,
      node: best?.node?.id ?? null,
    });
  }
  return graph;
}

function sameFile(a, b) {
  if (a === b) return true;
  const base = (p) => p.split(/[\\/]/).pop();
  return base(a) === base(b) && (a.endsWith(b) || b.endsWith(a));
}

function literalText(value) {
  if (value == null) return '';
  if (typeof value !== 'object') return String(value);
  switch (value.kind) {
    case 'literal':
      return value.raw ?? JSON.stringify(value.value);
    case 'duration':
      return `${value.value}${value.unit}`;
    case 'ident':
      return value.name;
    case 'list':
      return '[' + (value.items ?? []).map(literalText).join(', ') + ']';
    case 'call':
      return exprText(value);
    default:
      return value.kind ?? '';
  }
}

export function ruleLabel(rule) {
  return rule.path ? (rule.kind ? rule.kind + ' ' : '') + rule.path : (rule.name ?? rule.kind);
}

function clauseText(clause) {
  if (clause.kind === 'onerror') return 'on error ' + clause.error + ': ' + exprText(clause.expr);
  return clause.kind + ': ' + exprText(clause.expr ?? clause.value);
}

function onErrorRows(member) {
  const counts = new Map();
  for (const c of member.clauses ?? []) {
    if (c.kind === 'onerror') counts.set(c.error, (counts.get(c.error) ?? 0) + 1);
  }
  const rows = [];
  for (const [error, count] of counts) {
    const clause = (member.clauses ?? []).find((c) => c.kind === 'onerror' && c.error === error);
    rows.push({ error, expr: exprText(clause.expr), single: count === 1 });
  }
  return rows;
}

function singleClause(member, kind) {
  const found = (member.clauses ?? []).filter((c) => c.kind === kind);
  return found.length === 1 ? exprText(found[0].expr) : null;
}

// Which names an example invokes, read from the tree: a call whose callee is a
// name. A local with the same name is not a call, so it is not a use.
function calledNames(node, acc = new Set()) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const entry of node) calledNames(entry, acc);
    return acc;
  }
  if (node.kind === 'call' && node.callee?.kind === 'ident' && node.callee.name) acc.add(node.callee.name);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'kind') continue;
    calledNames(value, acc);
  }
  return acc;
}

function typeText(type) {
  if (!type) return '';
  switch (type.kind) {
    case 'named':
      return (type.args ?? []).length
        ? `${type.name}<${type.args.map((a) => typeText(a.value)).join(', ')}>`
        : type.name;
    case 'optional':
      return typeText(type.inner) + '?';
    case 'union':
      return (type.variants ?? []).map(typeText).join(' | ');
    case 'record':
      return '{ ' + (type.fields ?? []).map((f) => `${f.name}: ${typeText(f.type)}`).join(', ') + ' }';
    default:
      return type.kind ?? '';
  }
}

function exprText(expr) {
  if (!expr) return '';
  if (typeof expr === 'string') return expr;
  switch (expr.kind) {
    case 'ident':
      return expr.name;
    case 'literal':
      return expr.raw ?? JSON.stringify(expr.value);
    case 'member':
      return `${exprText(expr.object)}.${expr.property}`;
    case 'call':
      return `${exprText(expr.callee)}(${(expr.args ?? []).map((a) => exprText(a.value ?? a)).join(', ')})`;
    case 'unary':
      return expr.op + exprText(expr.operand);
    case 'binary':
      return `${exprText(expr.left)} ${expr.op} ${exprText(expr.right)}`;
    case 'duration':
      return `${expr.value}${expr.unit}`;
    default:
      return expr.kind ?? '';
  }
}

export { KIND_RANK };

// Who touches whom. The canvas highlights a node's neighbourhood on hover, and
// doing that from geometry (as the search filter does) would light up the wrong
// wires the moment two nodes share an edge — so it is answered from the model.
export function neighbourhood(graph, id) {
  const edges = graph.edges.filter((edge) => edge.from === id || edge.to === id);
  const nodes = new Set([id]);
  for (const edge of edges) {
    nodes.add(edge.from);
    nodes.add(edge.to);
  }
  return { nodes, edges: new Set(edges.map((edge) => edge.id)) };
}
