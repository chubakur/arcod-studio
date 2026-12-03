// arcod studio — a read-only projection of an .arc module.
// Nothing here writes to the spec: the canvas is rebuilt from the compiler's AST
// on every run, so the text stays the only source of truth.

import { renderSvg, colorFor, edgeColor, kindLabel } from '../src/svg.mjs?v=b4eee81c';
import { layoutGraph } from '../src/layout.mjs?v=b4eee81c';
import { neighbourhood } from '../src/graph.mjs?v=b4eee81c';
import { createBackend } from './backend.js?v=b4eee81c';
import { buildHash, decodeSpec, encodeSpec, readHash } from './share.js?v=b4eee81c';
import { zipStore } from '../src/zip.mjs?v=b4eee81c';
import { fieldValue, validateValue } from '../src/edit.mjs?v=b4eee81c';
import {
  clausePreview,
  effectChoices,
  errorChoices,
  expressionControl,
  knownRoutes,
  routeControl,
  tokenControl,
  typeChoices,
  typeControl,
} from './fields.js?v=b4eee81c';

const state = {
  data: null,
  graph: null,
  layout: null,
  view: { x: 0, y: 0, k: 1 },
  selected: null,
  query: '',
  refs: false,
  // Kinds the legend has switched off. Hiding is a rebuild, not a filter: the
  // lanes close up instead of leaving holes where the boxes used to be.
  hide: new Set(),
  env: 'all',
  svg: null,
  nodeEls: new Map(),
  drag: null,
};

// A handle for debugging and for the odd console poke: the canvas state is
// otherwise invisible from outside the module.
window.__studio = state;

const $ = (sel) => document.querySelector(sel);

// Kinds that only exist in the reference layer.
const RAILED = new Set(['capability', 'provider', 'type']);

init();

async function init() {
  let data;
  const shared = await readSharedSpec();
  state.shared = Boolean(shared);
  state.backend = await createBackend(shared ? { source: shared.text, name: shared.name } : {});
  try {
    // ?env=prod makes a link shareable; the value is validated by the server.
    const search = new URLSearchParams(location.search);
    const refsParam = search.get('refs');
    state.hide = new Set((search.get('hide') ?? '').split(',').filter(Boolean));
    state.refs = refsParam === 'all';
    const wanted = search.get('env') ?? '';
    // No ?refs= means "let the server decide": a module with no flow at all is
    // drawn with its references, because an empty canvas helps nobody.
    data = await loadGraph(wanted, refsParam == null ? undefined : refsParam === 'all');
  } catch (error) {
    banner('Cannot load /graph.json — start the viewer with "arcod-graph <spec> --serve". (' + error.message + ')');
    return;
  }
  state.data = data;
  fillEnvironments(data);
  applyPayload(data);
  wire();
  fit();

  if (state.backend.mode === 'static') initStatic();
  else document.documentElement.classList.add('static');

  const hash = new URLSearchParams(location.hash.slice(1));
  const node = hash.get('n');
  if (node && state.nodeEls.has(node)) select(node);
}

// refs: true / false is an explicit choice, undefined is "let the server pick".
function loadGraph(env, refs) {
  return state.backend.load(env, refs);
}

function fillEnvironments(data) {
  const select = $('#env');
  const envs = data.environments ?? [];
  select.innerHTML = '';
  if (envs.length === 0) {
    select.parentElement.style.display = 'none';
    return;
  }
  select.parentElement.style.display = '';
  const all = document.createElement('option');
  all.value = 'all';
  all.textContent = 'all';
  select.appendChild(all);
  for (const name of envs) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  }
  select.value = data.env ?? 'all';
}

// Undo is one step, so the button is either armed or not — there is no history
// to walk and nothing to grey out halfway.
// A one-line report under the header: undo is the only action with no panel to
// put a note in.
function flash(text, bad = false) {
  const line = document.getElementById('flash');
  if (!line) return;
  line.textContent = text;
  line.className = 'flash' + (bad ? ' bad' : '');
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => {
    line.textContent = '';
    line.className = 'flash';
  }, 4000);
}

async function undoLast() {
  const button = document.getElementById('undo');
  const before = button.title;
  button.disabled = true;
  button.textContent = 'undoing…';
  try {
    const body = await state.backend.undo({ env: state.data.env });
    if (!body.ok) {
      button.textContent = 'Undo';
      showUndoState(state.data);
      flash('nothing to undo: ' + (body.error ?? 'the last edit is gone'), true);
      return;
    }
    applyPayload(body.payload);
    clearSelection();
    flash(body.undone ? 'undid ' + body.undone : 'undid the last edit');
  } catch (error) {
    button.textContent = 'Undo';
    showUndoState(state.data);
    flash('cannot reach the server: ' + error.message, true);
  } finally {
    button.textContent = 'Undo';
    button.title = before;
  }
}

function showUndoState(data) {
  const button = document.getElementById('undo');
  if (!button) return;
  const undo = data?.undo ?? { available: false };
  button.disabled = !undo.available;
  button.title = undo.available && undo.label
    ? 'undo: ' + undo.label + ' (u)'
    : undo.available
      ? 'undo the last edit (u)'
      : 'nothing to undo yet';
}

// Watch mode: the server re-reads the file on its own, so the page has to notice.
// Polling is enough at this scale and it is honest — no socket to reconnect, no
// state to keep. Only the version matters: our own edit is already on screen.
function watchForDiskChanges() {
  if (!state.data?.watch) return;
  if (state.watchTimer) clearInterval(state.watchTimer);
  state.watchVersion = state.data.version;
  state.watchTimer = setInterval(async () => {
    try {
      const fresh = await loadGraph(state.env, state.refs);
      if (!fresh || fresh.version === state.watchVersion) return;
      state.watchVersion = fresh.version;
      applyPayload(fresh);
      flash('re-read from disk');
    } catch {
      /* the server is restarting, or the file is briefly unreadable */
    }
  }, 2000);
}

function applyPayload(data) {
  state.data = data;
  showUndoState(data);
  // The address bar is the only place this text survives a refresh in a static
  // build, so it follows every accepted change (debounced, and cached).
  if (state.backend && state.backend.mode === 'static') syncHash();
  state.env = data.env ?? 'all';
  state.refs = data.refs === true;
  // The backend reads this so a mutation answers with the same layer.
  if (typeof window !== 'undefined') window.ARCOD_REFS = state.refs;
  const refsButton = $('#refs');
  refsButton.classList.toggle('on', state.refs);
  refsButton.title = state.refs
    ? 'hide the reference layer: capabilities, providers, types'
    : 'draw capabilities, providers and types (r)';
  $('#module').textContent = data.module.name + (data.module.version ? ' ' + data.module.version : '');
  const where = shortPath(data.spec) + (data.module.meta && data.module.meta.owner ? ' · ' + data.module.meta.owner : '');
  $('#spec').textContent = where;


  state.graph = {
    module: data.module,
    nodes: data.nodes,
    edges: data.edges,
    groups: data.groups,
    diagnostics: data.diagnostics,
  };
  // The layout runs here, not on the server: the legend can hide a kind without
  // a round trip, and both backends answer with the same graph anyway. Same
  // module as the CLI, so the picture does not drift from the exported SVG.
  state.layout = layoutGraph(state.graph, { refs: state.refs, hide: state.hide });

  legend();
  watchForDiskChanges();
  showSamplePicker(data);
  paint();
  repaintCounts();

  const errors = data.diagnostics.filter((d) => d.severity === 'error');
  const warnings = data.diagnostics.filter((d) => d.severity !== 'error');
  if (errors.length > 0) {
    banner(
      errors.length + ' error' + (errors.length === 1 ? '' : 's') + ' — ' + errors[0].code + ': ' + errors[0].message,
      'error',
    );
  } else if (warnings.length > 0) {
    // A warning is not a red banner: a sample with twenty "no examples" notes is
    // not broken, and shouting at it would hide the day something is.
    banner(
      warnings.length + ' warning' + (warnings.length === 1 ? '' : 's') + ' — ' + warnings[0].code + ': ' + warnings[0].message,
      'warn',
    );
  } else {
    $('#banner').classList.remove('show', 'warn', 'error');
  }
}


function paint() {
  const stage = $('#stage');
  stage.querySelectorAll('svg').forEach((el) => el.remove());
  // The renderer needs to know which layer is on: it drops reference edges
  // unless asked, and a module whose only edges are references looked empty.
  stage.insertAdjacentHTML('beforeend', renderSvg(state.graph, state.layout, { refs: state.data.refs === true }));
  state.svg = stage.querySelector('svg');
  state.nodeEls = new Map();
  state.svg.querySelectorAll('[data-node]').forEach((g) => state.nodeEls.set(g.getAttribute('data-node'), g));
  state.svg.querySelectorAll('.edge').forEach((g) => {
    const path = g.querySelector('path');
    if (path) path.style.pointerEvents = 'stroke';
  });
  applyView();
  applyFilter();
  wireFocus();
  if (state.selected && state.nodeEls.has(state.selected)) state.nodeEls.get(state.selected).classList.add('selected');
  else if (state.selected) state.selected = null;
  applyFocus();
}

// ------------------------------------------------------------------ viewport
function applyView() {
  if (!state.svg) return;
  const { x, y, k } = state.view;
  state.svg.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + k + ')';
}

function fit() {
  const stage = $('#stage');
  const rect = stage.getBoundingClientRect();
  const { width, height } = state.layout;
  if (!width || !height) return;
  const k = Math.min((rect.width - 64) / width, (rect.height - 64) / height, 1.15);
  state.view = { k, x: (rect.width - width * k) / 2, y: (rect.height - height * k) / 2 };
  applyView();
}

function zoomAt(clientX, clientY, factor) {
  const rect = $('#stage').getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const from = state.view.k;
  const to = Math.max(0.15, Math.min(3, from * factor));
  const ratio = to / from;
  state.view = {
    k: to,
    x: px - (px - state.view.x) * ratio,
    y: py - (py - state.view.y) * ratio,
  };
  applyView();
}

function fitNodes(ids) {
  const nodes = state.layout.nodes.filter((n) => ids.has(n.id));
  if (nodes.length === 0) return;
  const stage = $('#stage');
  const rect = stage.getBoundingClientRect();
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y + n.h));
  const w = Math.max(80, maxX - minX);
  const h = Math.max(60, maxY - minY);
  const k = Math.min((rect.width - 120) / w, (rect.height - 120) / h, 1.3);
  state.view = {
    k,
    x: (rect.width - w * k) / 2 - minX * k,
    y: (rect.height - h * k) / 2 - minY * k,
  };
  applyView();
}

// ------------------------------------------------------------------- controls
function wire() {
  const stage = $('#stage');

  stage.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.0015));
  }, { passive: false });

  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    // setPointerCapture retargets every later pointer event to the stage, so the
    // node under the cursor has to be recorded now: by pointerup the target is
    // already the stage, and every click would look like a click on empty canvas.
    const hit = event.target.closest ? event.target.closest('[data-node]') : null;
    stage.setPointerCapture(event.pointerId);
    state.drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      ox: state.view.x,
      oy: state.view.y,
      moved: false,
      hit: hit ? hit.getAttribute('data-node') : null,
    };
    stage.classList.add('dragging');
  });

  stage.addEventListener('pointermove', (event) => {
    const drag = state.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    state.view.x = drag.ox + dx;
    state.view.y = drag.oy + dy;
    applyView();
  });

  stage.addEventListener('pointerup', (event) => {
    const drag = state.drag;
    stage.classList.remove('dragging');
    state.drag = null;
    if (!drag || drag.moved) return;
    // The drag started on a node: that node is the click, whatever the pointer
    // capture did to the event target. A drag that moved is a pan, not a click.
    if (drag.hit) select(drag.hit);
    else clearSelection();
  });

  // Switching environment rebuilds on the server: the node set changes, so the
  // layout must be recomputed instead of hiding nodes out of a fixed picture.
  $('#env').addEventListener('change', async (event) => {
    const select = event.target;
    const value = select.value;
    select.disabled = true;
    try {
      const data = await loadGraph(value);
      state.selected = null;
      applyPayload(data);
      fit();
      state.env = value;
      syncQuery();
    } catch (error) {
      banner('Cannot load env "' + value + '": ' + error.message);
    } finally {
      select.disabled = false;
    }
  });

  $('#new-service').addEventListener('click', () => newServicePanel());
  $('#new-spec').addEventListener('click', () => newSpecPanel());
  $('#new-project').addEventListener('click', () => newProjectPanel());
  $('#export').addEventListener('click', () => exportProject());
  $('#new-type').addEventListener('click', () => newTypePanel());
  $('#new-workflow').addEventListener('click', () => newWorkflowPanel());
  $('#fit').addEventListener('click', fit);
  $('#zoom-in').addEventListener('click', () => zoomAt(window.innerWidth / 2, window.innerHeight / 2, 1.25));
  $('#zoom-out').addEventListener('click', () => zoomAt(window.innerWidth / 2, window.innerHeight / 2, 0.8));
  // The reference layer is a rebuild, like env: capabilities and types take
  // columns of their own, so hiding them has to move the lanes, not punch holes.
  $('#refs').addEventListener('click', () => toggleRefs());
  $('#undo').addEventListener('click', undoLast);

  const q = $('#q');
  q.addEventListener('input', () => {
    state.query = q.value.trim().toLowerCase();
    applyFilter();
  });
  q.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      const ids = matchIds();
      if (ids.size > 0) fitNodes(ids);
    }
    if (event.key === 'Escape') q.value = '';
  });

  window.addEventListener('keydown', (event) => {
    if (event.target.tagName === 'INPUT') return;
    if (event.key === 'f') fit();
    if (event.key === 'r') toggleRefs();
    if (event.key === '/') { event.preventDefault(); $('#q').focus(); }
    if (event.key === 'u' && !$('#undo').disabled) undoLast();
    if (event.key === 'Escape') clearSelection();
  });

  window.addEventListener('hashchange', () => {
    const node = new URLSearchParams(location.hash.slice(1)).get('n');
    if (node) select(node, { scroll: false });
  });
}

// A server started with --samples has more than one spec behind it: the header
// offers them, and switching is one call — same process, same edit loop, another
// directory. The static build has its own picker over the bundled files.
function showSamplePicker(data) {
  const select = document.getElementById('sample');
  if (!select || state.backend?.mode !== 'server') return;
  const samples = data?.samples;
  if (!Array.isArray(samples) || samples.length === 0) {
    select.parentElement.style.display = 'none';
    return;
  }
  // The list is rebuilt when the set of specs changes, not once: a spec created
  // from the panel has to appear in the picker that created it.
  const signature = samples.map((sample) => sample.id).join(',');
  if (select.dataset.signature !== signature) {
    select.innerHTML = '';
    for (const sample of samples) {
      const option = document.createElement('option');
      option.value = sample.id;
      option.textContent = sample.name;
      select.appendChild(option);
    }
    select.dataset.signature = signature;
    const fresh = document.getElementById('new-spec');
    if (fresh) fresh.classList.add('on');
  }
  select.parentElement.style.display = '';
  if (select.dataset.bound !== 'server') {
    select.dataset.bound = 'server';
    select.addEventListener('change', async () => {
      const id = select.value;
      select.disabled = true;
      try {
        const body = await state.backend.openSample({ id, env: state.data.env });
        if (!body.ok) {
          banner('Cannot open ' + id + ': ' + (body.error ?? 'rejected'));
          return;
        }
        clearSelection();
        applyPayload(body.payload);
        fit();
      } catch (error) {
        banner('Cannot open ' + id + ': ' + error.message);
      } finally {
        select.disabled = false;
      }
    });
  }
  if (data.sample) select.value = data.sample;
}

function syncQuery() {
  const params = new URLSearchParams();
  if (state.env && state.env !== 'all') params.set('env', state.env);
  if (state.refs) params.set('refs', 'all');
  if (state.hide.size > 0) params.set('hide', [...state.hide].join(','));
  const query = params.toString() ? '?' + params.toString() : '';
  history.replaceState(null, '', location.pathname + query + location.hash);
}

// ---------------------------------------------------------------- static build
// GitHub Pages has no process behind the page: the compiler runs in the tab, so
// a spec arrives as a file and leaves as a download. Nothing here has a server.
function initStatic() {
  document.documentElement.classList.add('static');

  const select = $('#sample');
  const samples = window.ARCOD_SAMPLES ?? [];
  if (state.shared) {
    // The page was opened from a share link: say so instead of pretending one of
    // the bundled samples is on screen.
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'from link';
    select.appendChild(option);
    select.value = '';
  }
  for (const sample of samples) {
    const option = document.createElement('option');
    option.value = sample.path;
    option.textContent = sample.name;
    select.appendChild(option);
  }
  if (samples.length === 0) select.parentElement.style.display = 'none';

  select.addEventListener('change', async () => {
    if (!select.value) return;
    select.disabled = true;
    try {
      const res = await fetch(select.value, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      applyPayload(state.backend.setSource(text, select.value.split('/').pop()));
      state.projectName = null;
      state.selected = null;
      clearSelection();
      fit();
    } catch (error) {
      banner('Cannot load ' + select.value + ': ' + error.message);
    } finally {
      select.disabled = false;
    }
  });

  $('#share').addEventListener('click', () => shareLink());
  $('#open-file').addEventListener('click', () => $('#file').click());
  $('#file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    try {
      applyPayload(state.backend.setSource(text, file.name));
      state.projectName = null;
      clearSelection();
      fit();
      banner(file.name + ' · in this tab only — download to keep it');
    } catch (error) {
      banner('Cannot open ' + file.name + ': ' + error.message);
    }
  });

  $('#download').addEventListener('click', () => {
    const name = (state.data && state.data.spec ? state.data.spec.split('/').pop() : 'main.arc') || 'main.arc';
    saveBytes(name, new TextEncoder().encode(state.backend.text), 'text/plain;charset=utf-8');
  });

  if (!state.data.diagnostics || state.data.diagnostics.length === 0) {
    banner('Static build: the compiler runs in this tab. Edits stay here until you download the .arc file or export the project as a zip.');
  }
}

// --------------------------------------------------------------------- sharing
// The fragment is the document. On Pages there is nowhere else to keep the spec
// between two visits, so the link carries it: deflate, base64url, '#s=...'. It
// is also why a refresh never loses an edit.
async function readSharedSpec() {
  const params = readHash(location.hash);
  const payload = params.get('s');
  if (!payload) return null;
  if (!window.ARCOD_STATIC) return null;
  try {
    const text = await decodeSpec(payload);
    return { text, name: 'shared.arc' };
  } catch (error) {
    banner('This link could not be decoded: ' + error.message, 'error');
    return null;
  }
}

let hashTimer = null;
let encoded = { text: null, payload: null };

async function encodeCached(text) {
  if (encoded.text === text && encoded.payload) return encoded.payload;
  const payload = await encodeSpec(text);
  encoded = { text, payload };
  return payload;
}

function syncHash() {
  if (!state.backend) return;
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 300);
}

async function writeHash() {
  const node = state.selected ?? null;
  let spec = null;
  if (state.backend.mode === 'static' && state.backend.text) {
    try {
      spec = await encodeCached(state.backend.text);
    } catch {
      spec = null;
    }
  }
  const hash = spec || node ? buildHash({ spec, node }) : '';
  const next = location.pathname + location.search + hash;
  if (location.pathname + location.search + location.hash !== next) history.replaceState(null, '', next);
}

async function shareLink() {
  clearTimeout(hashTimer);
  await writeHash();
  const url = location.href;
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    /* clipboard is a permission, the address bar already has the link */
  }
  if (url.length > 12000) {
    banner('Link copied, but it is ' + url.length + ' characters — some chat apps will cut it', 'warn');
  } else {
    banner('Link copied: the whole spec is in it, nothing is uploaded anywhere', 'info');
  }
}

function matchIds() {
  const q = state.query;
  const ids = new Set();
  if (!q) return ids;
  for (const node of state.graph.nodes) {
    const hay = [node.id, node.label, node.sub, node.kind].join(' ').toLowerCase();
    if (hay.includes(q)) ids.add(node.id);
  }
  return ids;
}

function applyFilter() {
  const ids = matchIds();
  const active = state.query !== '' && ids.size > 0;
  for (const [id, el] of state.nodeEls) {
    const hit = !active || ids.has(id);
    el.classList.toggle('dim', !hit);
    el.classList.toggle('hit', active && hit && ids.size <= 3);
  }
  state.svg.querySelectorAll('.edge').forEach((g) => {
    g.classList.toggle('dim', active && !(ids.has(g.getAttribute('data-from')) || ids.has(g.getAttribute('data-to'))));
  });
}


// ------------------------------------------------------------ hover focus
// A reference layer is only readable one node at a time. Hovering a box lights
// its own wires and drops everything else to a wash; the selection keeps that
// focus when the pointer leaves, so you can walk to the inspector without
// losing the thread.
function wireFocus() {
  if (!state.svg) return;
  state.svg.addEventListener('mouseover', (event) => {
    const nodeEl = event.target.closest('[data-node]');
    if (nodeEl) {
      state.hovered = { kind: 'node', id: nodeEl.getAttribute('data-node') };
      return applyFocus();
    }
    const edgeEl = event.target.closest('.edge');
    if (edgeEl) {
      state.hovered = {
        kind: 'edge',
        id: edgeEl.getAttribute('data-from') + '->' + edgeEl.getAttribute('data-to') + ':' + edgeEl.getAttribute('data-kind'),
        from: edgeEl.getAttribute('data-from'),
        to: edgeEl.getAttribute('data-to'),
      };
      return applyFocus(state.hovered);
    }
    state.hovered = null;
    applyFocus();
  });
  state.svg.addEventListener('mouseleave', () => {
    state.hovered = null;
    applyFocus();
  });
}

function focusedIds() {
  const target = state.hovered ?? (state.selected ? { kind: 'node', id: state.selected } : null);
  if (!target) return null;
  if (target.kind === 'node') return { nodes: neighbourhood(state.graph, target.id), edgeId: null };
  return { nodes: { nodes: new Set([target.from, target.to]), edges: new Set([target.id]) }, edgeId: target.id };
}

function applyFocus() {
  if (!state.svg) return;
  const focus = focusedIds();
  for (const [id, el] of state.nodeEls) {
    el.classList.toggle('muted', focus ? !focus.nodes.nodes.has(id) : false);
  }
  for (const el of state.svg.querySelectorAll('.edge')) {
    const id = el.getAttribute('data-from') + '->' + el.getAttribute('data-to') + ':' + el.getAttribute('data-kind');
    const lit = focus ? focus.nodes.edges.has(id) : false;
    el.classList.toggle('muted', focus ? !lit : false);
    el.classList.toggle('lit', lit);
  }
}

// The legend is not decoration: it is the density control. A module with eight
// providers and seventeen type references is correct and unreadable at the same
// time, and the answer to that is to draw fewer things — not to draw them
// fainter — so a click on a kind takes that column out of the picture.
function legend() {
  const kinds = [...new Set(state.graph.nodes.map((n) => n.kind))];
  const order = ['service', 'op', 'job', 'saga', 'workflow', 'step', 'example', 'capability', 'provider', 'ui', 'type'];
  kinds.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const box = $('#legend');
  box.innerHTML = kinds
    .map((kind) => {
      const color = colorFor({ kind });
      // With the reference layer off, a capability is not drawn either: the
      // legend says so, and clicking it is how you ask for the layer back.
      const railed = RAILED.has(kind) && !state.refs;
      const off = state.hide.has(kind) || railed;
      const count = state.graph.nodes.filter((n) => n.kind === kind).length;
      return (
        '<button class="item' +
        (off ? ' off' : '') +
        '" data-kind="' + kind + '" title="' +
        (off ? 'show ' : 'hide ') + count + ' ' + kindLabel(kind) + (count === 1 ? '' : 's') +
        '">' +
        '<span class="dot" style="background:' + color + '"></span>' + kindLabel(kind) + '</button>'
      );
    })
    .join('');
  box.querySelectorAll('[data-kind]').forEach((item) => {
    item.addEventListener('click', () => toggleKind(item.getAttribute('data-kind')));
  });
}

function toggleKind(kind) {
  // Asking for a capability while the reference layer is off means asking for
  // the layer, not for a hidden column nobody can see.
  if (RAILED.has(kind) && !state.refs && !state.hide.has(kind)) return toggleRefs();
  if (state.hide.has(kind)) state.hide.delete(kind);
  else state.hide.add(kind);
  if (state.hide.has(kind) && state.selected && state.graph.nodes.find((n) => n.id === state.selected)?.kind === kind) {
    clearSelection();
  }
  relayout();
}

async function toggleRefs() {
  const next = !state.refs;
  const button = $('#refs');
  button.disabled = true;
  try {
    const data = await loadGraph(state.env, next);
    state.refs = next;
    applyPayload(data);
    fit();
    syncQuery();
  } catch (error) {
    banner('Cannot switch the reference layer: ' + error.message);
  } finally {
    button.disabled = false;
  }
}

// Everything that changes what is drawn goes through here, so the picture, the
// counts, the legend and the address bar cannot disagree.
function relayout() {
  state.layout = layoutGraph(state.graph, { refs: state.refs, hide: state.hide });
  legend();
  paint();
  repaintCounts();
  state.hovered = null;
  applyFocus();
  if (state.selected && !state.nodeEls.has(state.selected)) clearSelection({ hash: false });
  syncQuery();
}

function repaintCounts() {
  const drawn = state.layout.nodes.length;
  const total = state.graph.nodes.length;
  const hidden = total - drawn;
  $('#counts').innerHTML =
    '<span><b>' + drawn + '</b>' + (hidden > 0 ? '/' + total : '') + ' nodes</span>' +
    '<span><b>' + state.layout.edges.length + '</b> edges</span>' +
    '<span><b>' + state.layout.groups.length + '</b> groups</span>' +
    (hidden > 0
      ? '<span class="muted">' +
        (state.refs ? 'hidden: ' + [...state.hide].join(', ') + ' — click the legend' : 'refs hidden — press r') +
        '</span>'
      : '');
}

// ------------------------------------------------------------------ selection
function select(id, opts = {}) {
  const node = state.graph.nodes.find((n) => n.id === id);
  if (!node) return;
  state.selected = id;
  for (const [nodeId, el] of state.nodeEls) el.classList.toggle('selected', nodeId === id);
  applyFocus();
  if (opts.scroll !== false) {
    const p = state.layout.nodes.find((n) => n.id === id);
    if (p) {
      const stage = $('#stage');
      const rect = stage.getBoundingClientRect();
      const cx = (p.x + p.w / 2) * state.view.k + state.view.x;
      const cy = (p.y + p.h / 2) * state.view.k + state.view.y;
      if (cx < 60 || cy < 60 || cx > rect.width - 60 || cy > rect.height - 60) {
        state.view.x += rect.width / 2 - cx;
        state.view.y += rect.height / 2 - cy;
        applyView();
      }
    }
  }
  if (opts.hash !== false) syncHash();
  renderAside(node);
}

function clearSelection(opts = {}) {
  state.selected = null;
  for (const el of state.nodeEls.values()) el.classList.remove('selected');
  applyFocus();
  if (opts.hash !== false) syncHash();
  $('#aside').innerHTML =
    '<p class="empty">Pick a node. The canvas is a projection of the <code>.arc</code> file — it never becomes the source of truth.</p>';
}

// ------------------------------------------------------------------- inspector
function renderAside(node) {
  const aside = $('#aside');
  aside.innerHTML = '';

  const kind = document.createElement('div');
  kind.className = 'kind';
  kind.innerHTML = '<span class="dot" style="background:' + colorFor(node) + '"></span>' + kindLabel(node.kind);
  aside.appendChild(kind);

  const title = document.createElement('h2');
  title.textContent = node.label;
  aside.appendChild(title);

  const where = document.createElement('div');
  where.className = 'where';
  where.textContent = shortPath(node.file) + (node.loc ? ':' + node.loc.line + '–' + node.loc.endLine : '');
  aside.appendChild(where);

  if (node.diagnostics && node.diagnostics.length > 0) {
    for (const diag of node.diagnostics) {
      const box = document.createElement('div');
      box.className = 'diag';
      box.innerHTML = '<b>' + escape(diag.code) + '</b> ' + escape(diag.message);
      aside.appendChild(box);
    }
  }

  const details = node.details || {};
  const editableNode = node.kind === 'op' || node.kind === 'job';
  const rows = [];
  if (details.public !== undefined) rows.push(['visibility', details.public ? 'public' : 'internal']);
  if (details.auth) rows.push(['auth', 'required']);
  if (details.returns && !editableNode) rows.push(['returns', details.returns]);
  if (details.call) rows.push(['calls', details.call]);
  if (details.steps != null) rows.push(['when', details.steps + (details.steps === 1 ? ' step' : ' steps')]);
  if (details.assertions != null) {
    rows.push(['then', details.assertions + (details.assertions === 1 ? ' assertion' : ' assertions')]);
  }
  if (details.needs && details.needs.length) rows.push(['needs', details.needs.join(', ')]);
  if (details.onFail) rows.push(['on fail', details.onFail]);
  if (details.trigger) rows.push(['trigger', details.trigger]);
  if (details.overlap) rows.push(['overlap', details.overlap]);
  if (details.catchup) rows.push(['catchup', details.catchup]);
  if (details.retry != null) rows.push(['retry', String(details.retry)]);
  if (details.timeout) rows.push(['timeout', details.timeout]);
  if (details.impl) rows.push(['impl', details.impl]);
  if (details.external) rows.push(['mode', 'external']);
  if (details.language) rows.push(['language', details.language]);
  if (details.theme) rows.push(['theme', details.theme]);
  if (details.render) rows.push(['render', details.render]);
  if (details.slides) rows.push(['slides', String(details.slides)]);
  if (details.env) rows.push(['environment', details.env]);
  if (details.alias) rows.push(['bind alias', details.alias]);

  if (rows.length > 0) {
    aside.appendChild(section('contract', rows.map(([k, v]) => row(k, v))));
  }

  const listRows = [];
  if (details.params && details.params.length) listRows.push(['params', chips(details.params)]);
  if (details.calls && details.calls.length) listRows.push(['calls', chips(details.calls)]);
  if (details.uses && details.uses.length) listRows.push(['uses', chips(details.uses)]);
  if (!editableNode && details.effects && details.effects.length) listRows.push(['effects', chips(details.effects)]);
  if (!editableNode && details.errors && details.errors.length) listRows.push(['errors', chips(details.errors)]);
  if (details.roles && details.roles.length) listRows.push(['roles', chips(details.roles)]);
  // A service shows its rules as removable chips further down; everything else
  // keeps the read-only list.
  if (details.rules && details.rules.length && node.kind !== 'service') {
    listRows.push(['rules', chips(details.rules)]);
  }
  if (details.guarantees && details.guarantees.length) listRows.push(['guarantees', chips(details.guarantees)]);
  if (details.contract && details.contract.length) listRows.push(['clauses', chips(details.contract)]);
  if (listRows.length > 0) {
    aside.appendChild(section('model', listRows.map(([k, v]) => rowHtml(k, v))));
  }

  // Only the clauses this tool can splice exactly are exposed for editing.
  // Everything else stays read-only on purpose: a half-editable inspector that
  // silently drops a clause would be worse than a viewer.
  if (editableNode) {
    // A `pre:` or `post:` line is editable only when there is exactly one of
    // it: with two, "the clause" is not a single range any more.
    const has = details.clauses ?? {};
    const single = (field) => (field === 'pre' ? details.preCount : details.postCount) === 1 && Boolean(details[field]);
    const present = (field) => (field === 'pre' || field === 'post' ? single(field) : has[field]);
    const editables = [renameRow(node, details)];
    for (const field of ['route', 'returns', 'pre', 'post', 'errors', 'effects']) {
      // The two name lists can be added back after they are removed, so their
      // row stays even when the clause is gone — otherwise "remove the clause"
      // would be a one-way door with no visible undo.
      const addable = field === 'errors' || field === 'effects';
      if (present(field) || addable) editables.push(editRow(node, field, present(field)));
    }
    aside.appendChild(section('edit · checked by arcod', editables));
    if (editableNode && (details.onErrors ?? []).length > 0) {
      aside.appendChild(onErrorSection(node, details.onErrors));
    }
  }

  if (node.kind === 'service' || node.kind === 'type') {
    aside.appendChild(section('rename · checked by arcod', [renameRow(node, details)]));
  }
  // An example is a declaration with one editable range — its assertion — and a
  // name that is a reference from nowhere, so the rename is the plain one.
  if (node.kind === 'example') {
    aside.appendChild(section('rename · checked by arcod', [renameRow(node, details)]));
    aside.appendChild(exampleThenSection(node, details));
    aside.appendChild(deleteExampleSection(node));
  }
  if (node.kind === 'service') aside.appendChild(addOperationSection(node));
  if (node.kind === 'service') aside.appendChild(examplesSection(node));
  if (node.kind === 'service') aside.appendChild(addExampleSection(node));
  if (node.kind === 'service' && details.rules && details.rules.length) aside.appendChild(rulesSection(node));
  if (node.kind === 'service') aside.appendChild(addRuleSection(node));
  if (node.kind === 'type') aside.appendChild(typeSection(node));
  if (editableNode) aside.appendChild(deleteOperationSection(node));

  const out = state.graph.edges.filter((e) => e.from === node.id);
  const inc = state.graph.edges.filter((e) => e.to === node.id);
  if (out.length > 0) aside.appendChild(links('outgoing', out, 'to'));
  if (inc.length > 0) aside.appendChild(links('incoming', inc, 'from'));

  const source = sourceExcerpt(node);
  if (source) aside.appendChild(section('source', [source]));

  function links(heading, edges, side) {
    const box = document.createElement('section');
    const h = document.createElement('h3');
    h.textContent = heading + ' · ' + edges.length;
    box.appendChild(h);
    for (const edge of edges) {
      const target = state.graph.nodes.find((n) => n.id === edge[side]);
      const button = document.createElement('button');
      button.className = 'link';
      button.innerHTML =
        '<span class="dot" style="background:' + edgeColor(edge.kind) + '"></span>' +
        '<span>' + escape(target ? target.label : edge[side]) + '</span>' +
        '<span class="tag">' + escape(edge.kind + (edge.label ? ' · ' + edge.label : '')) + '</span>';
      button.addEventListener('click', () => select(edge[side]));
      box.appendChild(button);
    }
    return box;
  }
}

// One row per clause, and the row owns the shape of that clause: a method list
// for the route, a completing box for the type, chips for the two name lists.
// The value the row hands to the server is still exactly one line of text, so
// the splice stays the same splice — the widget only decides what goes in it.
function editRow(node, field, present = true) {
  const details = node.details || {};
  // A scalar clause (route, returns, pre, post) is one value; a name list is
  // joined. A clause that is missing starts empty so it can be added.
  const scalar = ['route', 'returns', 'pre', 'post'].includes(field);
  const original = present ? (scalar ? String(details[field] ?? '') : fieldValue(details, field)) : '';

  const wrap = document.createElement('div');
  wrap.className = 'edit-wrap';
  wrap.dataset.field = field;

  const row = document.createElement('div');
  const wide = ['route', 'returns', 'pre', 'post'].includes(field);
  row.className = 'row edit' + (wide ? ' wide' : '');
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = field;

  const value = document.createElement('span');
  value.className = 'v';

  const note = document.createElement('div');
  note.className = 'note';

  const save = document.createElement('button');
  save.className = 'save';
  save.type = 'button';
  save.textContent = 'save';
  save.disabled = true;

  const control = makeControl();
  value.appendChild(control.el);
  value.appendChild(save);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);

  // Only a clause that exists can be removed. The return type lives in the
  // operation header, so it is edited in place and never deleted.
  wrap.appendChild(note);

  if (present && (field === 'errors' || field === 'effects')) {
    const stripLine = document.createElement('div');
    stripLine.className = 'strip-line';
    const strip = document.createElement('button');
    strip.className = 'strip';
    strip.type = 'button';
    strip.textContent = 'remove the ' + field + ' clause';
    strip.title = 'delete this line — arcod check still has the last word';
    strip.addEventListener('click', () => commit(''));
    stripLine.appendChild(strip);
    wrap.appendChild(stripLine);
  }

  function makeControl() {
    if (field === 'route') {
      const params = (details.params ?? []).map((param) => String(param).split(':')[0].trim());
      return routeControl({
        value: original,
        routes: knownRoutes(state.graph),
        params,
        onChange: refresh,
      });
    }
    if (field === 'returns') {
      return typeControl({ value: original, choices: typeChoices(state.graph), onChange: refresh });
    }
    if (field === 'pre' || field === 'post') {
      return expressionControl({ field, value: original, onChange: refresh });
    }
    const serviceId = 'svc:' + node.id.slice(node.id.indexOf(':') + 1).split('.')[0];
    return tokenControl({
      field,
      value: original,
      choices: field === 'errors' ? errorChoices(state.graph) : effectChoices(state.graph, serviceId),
      onChange: refresh,
    });
  }

  function refresh() {
    const current = control.getValue().trim();
    let problem = '';
    if (current === '') {
      if (!present) {
        // Nothing to fix: the row exists so the clause can be added.
        save.disabled = true;
        note.className = 'note';
        note.textContent = 'no ' + field + ' clause yet — pick one to write it';
        return;
      }
      problem = field === 'returns' ? 'a return type is required' : 'pick at least one — or remove the clause';
    } else {
      try {
        validateValue(field, current);
      } catch (error) {
        problem = error.message;
      }
    }
    const dirty = current !== original.trim();
    save.disabled = Boolean(problem) || !dirty;
    if (problem) {
      note.className = 'note bad';
      note.textContent = problem;
      return;
    }
    note.className = 'note';
    if (!dirty) {
      note.textContent = present ? '' : 'no ' + field + ' clause yet — pick one to write it';
      return;
    }
    note.textContent = field === 'route' ? '' : 'will write  ' + clausePreview(field, current);
  }

  wrap.addEventListener('keydown', (event) => {
    if (control.keydown && control.keydown(event)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Enter' && !save.disabled) {
      event.preventDefault();
      commit(control.getValue().trim());
    } else if (event.key === 'Escape') {
      control.setValue(original);
      refresh();
    }
  });

  save.addEventListener('click', () => commit(control.getValue().trim()));

  function lock(locked) {
    control.el.querySelectorAll('input, select, button').forEach((el) => {
      el.disabled = locked;
    });
  }

  async function commit(next) {
    const wanted = String(next ?? '').trim();
    save.disabled = true;
    lock(true);
    note.className = 'note pending';
    note.textContent = 'arcod check…';
    try {
      const body = await state.backend.edit({
        nodeId: node.id,
        field,
        value: wanted,
        env: state.data.env,
      });
      if (!body.ok) {
        lock(false);
        save.disabled = false;
        note.textContent = body.error || 'edit rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      select(node.id, { scroll: false });
      const fresh = document.querySelector('.edit-wrap[data-field="' + field + '"] .note');
      if (fresh) {
        // The transaction already knows what it replaced: say it, rather than a
        // bare "saved". A splice you cannot see is a splice you have to trust.
        fresh.textContent = body.changed
          ? wanted === ''
            ? 'clause removed · check clean'
            : 'saved · ' + changeText(body.before, body.after)
          : 'unchanged';
        fresh.className = 'note good';
      }
    } catch (error) {
      lock(false);
      save.disabled = false;
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    }
  }

  refresh();
  return wrap;
}

// Adding a node is the same transaction as editing one: the server inserts a
// block inside the service's contract and keeps it only if arcod check agrees.

// `on error X: expr` is a pair, so a row is per handler and names its error:
// editing "Invalid" must not silently rewrite "Conflict". Two handlers for the
// same error are not "the handler", so neither row is offered.
function onErrorSection(node, handlers) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'on error';
  box.appendChild(heading);

  for (const handler of handlers) {
    if (!handler.single) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML =
        '<span class="k">' + escape(handler.error) + '</span>' +
        '<span class="v dim">two handlers for this error — edit them in your editor</span>';
      box.appendChild(row);
      continue;
    }
    box.appendChild(onErrorRow(node, handler));
  }
  return box;
}

function onErrorRow(node, handler) {
  const wrap = document.createElement('div');
  wrap.className = 'edit-wrap';
  wrap.dataset.field = 'onerror';
  wrap.dataset.error = handler.error;

  const row = document.createElement('div');
  row.className = 'row edit wide';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = handler.error;
  key.title = 'on error ' + handler.error;

  const value = document.createElement('span');
  value.className = 'v';
  const original = String(handler.expr ?? '');
  const input = document.createElement('input');
  input.className = 'expr-input';
  input.spellcheck = false;
  input.value = original;
  input.setAttribute('aria-label', 'on error ' + handler.error);
  input.placeholder = 'result.id != null';

  const save = document.createElement('button');
  save.className = 'save';
  save.type = 'button';
  save.textContent = 'save';
  save.disabled = true;

  const note = document.createElement('div');
  note.className = 'note';

  value.appendChild(input);
  value.appendChild(save);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);
  wrap.appendChild(note);

  const refresh = () => {
    const current = input.value.trim();
    const dirty = current !== original.trim();
    save.disabled = !current || !dirty;
    if (!current) {
      note.className = 'note bad';
      note.textContent = 'a handler is one expression — to drop it, delete the line in your editor';
      return;
    }
    if (!dirty) {
      note.className = 'note';
      note.textContent = '';
      return;
    }
    note.className = 'note';
    note.textContent = 'will write  on error ' + handler.error + ': ' + current;
  };

  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !save.disabled) {
      event.preventDefault();
      commit(input.value.trim());
    } else if (event.key === 'Escape') {
      input.value = original;
      refresh();
    }
  });
  save.addEventListener('click', () => commit(input.value.trim()));

  async function commit(next) {
    save.disabled = true;
    input.disabled = true;
    note.className = 'note pending';
    note.textContent = 'arcod check…';
    try {
      const body = await state.backend.edit({
        nodeId: node.id,
        field: 'onerror',
        error: handler.error,
        value: next,
        env: state.data.env,
      });
      if (!body.ok) {
        input.disabled = false;
        save.disabled = false;
        note.textContent = body.error || 'edit rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      select(node.id, { scroll: false });
      const fresh = document.querySelector('.edit-wrap[data-error="' + handler.error + '"] .note');
      if (fresh) {
        fresh.textContent = body.changed
          ? 'saved · ' + (body.before === body.after ? 'unchanged' : body.before + ' → ' + body.after)
          : 'unchanged';
        fresh.className = 'note good';
      }
    } catch (error) {
      input.disabled = false;
      save.disabled = false;
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    }
  }

  refresh();
  return wrap;
}

// Renaming touches the declaration and every reference to it, so it is its own
// endpoint — but the same transaction: splice, check, revert on refusal.
function renameRow(node, details) {
  const detailsOf = details || {};
  const wrap = document.createElement('div');
  wrap.className = 'edit-wrap';
  wrap.dataset.field = 'name';

  const row = document.createElement('div');
  row.className = 'row edit';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = 'name';
  const value = document.createElement('span');
  value.className = 'v';
  const input = document.createElement('input');
  input.value = node.label;
  input.spellcheck = false;
  input.setAttribute(
    'aria-label',
    node.kind === 'service' ? 'service name' : node.kind === 'type' ? 'type name' : 'operation name',
  );
  const save = document.createElement('button');
  save.className = 'save';
  save.type = 'button';
  save.textContent = 'rename';
  save.disabled = true;
  value.appendChild(input);
  value.appendChild(save);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);

  const note = document.createElement('div');
  note.className = 'note';
  wrap.appendChild(note);
  void detailsOf;

  input.addEventListener('input', () => {
    save.disabled = input.value.trim() === node.label || input.value.trim() === '';
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !save.disabled) {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      input.value = node.label;
      save.disabled = true;
    }
  });
  save.addEventListener('click', commit);

  async function commit() {
    if (save.disabled) return;
    save.disabled = true;
    input.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.rename({
        nodeId: node.id,
        name: input.value.trim(),
        env: state.data.env,
      });
      if (!body.ok) {
        input.disabled = false;
        save.disabled = false;
        note.textContent = body.error || 'rename rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      const next = body.renamed ? body.renamed.to : node.id;
      if (state.nodeEls.has(next)) select(next, { scroll: false });
      const fresh = document.querySelector('.edit-wrap[data-field="name"] .note');
      if (fresh) {
        const refs = body.renamed?.references;
        fresh.textContent =
          refs > 0
            ? 'renamed · ' + refs + (refs === 1 ? ' reference' : ' references') + ' updated · check clean'
            : 'renamed · check clean';
        fresh.className = 'note good';
      }
    } catch (error) {
      input.disabled = false;
      save.disabled = false;
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    }
  }

  return wrap;
}

// A whole new service is the one edit that is not a splice: the block has no
// neighbour to copy from, so it is written in a fixed shape and then judged by
// the same gate as everything else.
// A type and a workflow are whole declarations, so the panel is the same shape
// as the one that adds a service: name, body, create — and the checker has the
// last word. The two differ only in what a body is.
function newTypePanel() {
  declPanel({
    kind: 'type',
    heading: 'Add a type',
    hint: 'appended after the last type — below the module block, above the services that use it.',
    fields: [
      { key: 'name', placeholder: 'TicketId' },
      { key: 'definition', placeholder: '{ id: uuid, title: string }' },
    ],
    action: 'create type',
    submit: (values) => state.backend.addType({ name: values.name, definition: values.definition, env: state.data.env }),
    created: (body) => 'type:' + body.added.replace(/^type:/, ''),
  });
}

function newWorkflowPanel() {
  declPanel({
    kind: 'workflow',
    heading: 'Add a workflow',
    hint: 'a workflow is what a schedule can attach to: trigger, then steps. This one starts with just the trigger.',
    fields: [
      { key: 'name', placeholder: 'Nightly' },
      { key: 'schedule', placeholder: '0 3 * * *' },
    ],
    action: 'create workflow',
    submit: (values) => state.backend.addWorkflow({ name: values.name, schedule: values.schedule, env: state.data.env }),
    // The graph calls it wf:, the text calls it workflow: — same node, two names.
    created: (body) => 'wf:' + body.added.replace(/^workflow:/, ''),
  });
}

function declPanel({ kind, heading, hint, fields, action, submit, created }) {
  state.selected = null;
  const aside = $('#aside');
  aside.innerHTML = '';

  const label = document.createElement('div');
  label.className = 'kind';
  label.textContent = 'new ' + kind;
  aside.appendChild(label);

  const title = document.createElement('h2');
  title.textContent = heading;
  aside.appendChild(title);

  const where = document.createElement('div');
  where.className = 'where';
  where.textContent = hint;
  aside.appendChild(where);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  const inputs = new Map();
  for (const field of fields) {
    const row = document.createElement('div');
    row.className = 'row edit wide';
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = field.key;
    const value = document.createElement('span');
    value.className = 'v';
    const input = document.createElement('input');
    input.placeholder = field.placeholder ?? '';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'new ' + kind + ' ' + field.key);
    inputs.set(field.key, input);
    value.appendChild(input);
    row.appendChild(key);
    row.appendChild(value);
    wrap.appendChild(row);
  }

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = action;
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);
  aside.appendChild(wrap);

  const values = () => Object.fromEntries([...inputs].map(([k, el]) => [k, el.value.trim()]));

  button.addEventListener('click', async () => {
    const current = values();
    if (Object.values(current).some((v) => !v)) {
      note.textContent = 'every field is required';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.className = 'note pending';
    note.textContent = 'arcod check…';
    try {
      const body = await submit(current);
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        button.disabled = false;
        return;
      }
      applyPayload(body.payload);
      const next = created(body);
      const drawn = state.nodeEls.has(next);
      if (drawn) select(next, { scroll: false });
      const fresh = document.querySelector('.add-form .note');
      if (fresh) {
        // Types are drawn when something uses them: a brand-new one has no edges
        // yet, and saying so is better than a picture that looks unchanged.
        fresh.textContent = drawn ? 'created · check clean' : 'created · check clean · nothing uses it yet, so it is not on the canvas';
        fresh.className = 'note good';
      }
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
      button.disabled = false;
    }
  });

  inputs.get(fields[0].key)?.focus();
}

// Starting from a blank spec is the one thing the canvas could not do: every
// sample is somebody else's services, and deleting your way to empty means
// deleting operations that examples still call. The template comes from the
// compiler (arcod new), so a spec made here is a spec made by the tool.
function newSpecPanel() {
  state.selected = null;
  const aside = $('#aside');
  aside.innerHTML = '';

  const kind = document.createElement('div');
  kind.className = 'kind';
  kind.textContent = 'new spec';
  aside.appendChild(kind);

  const title = document.createElement('h2');
  title.textContent = 'Start a spec';
  aside.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'where';
  hint.textContent = 'a directory with one module, one service and two operations — the same template as arcod new.';
  aside.appendChild(hint);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  const row = document.createElement('div');
  row.className = 'row edit';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = 'name';
  const value = document.createElement('span');
  value.className = 'v';
  const input = document.createElement('input');
  input.placeholder = 'billing';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'new spec name');
  value.appendChild(input);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'create spec';
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);
  aside.appendChild(wrap);
  input.focus();

  const create = async () => {
    const id = input.value.trim();
    if (!id) {
      note.textContent = 'a name, e.g. billing';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.textContent = 'arcod new…';
    note.className = 'note pending';
    try {
      const body = await state.backend.newSpec({ id, env: state.data.env });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      clearSelection();
      applyPayload(body.payload);
      fit();
      flash('created ' + id + ' · check clean · nothing uses it yet');
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  };
  button.addEventListener('click', create);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') create();
  });
}

// A project, not just a spec: a directory with main.arc and the two files
// `arcod new` writes next to it. In the tab there is no disk, so the page builds
// the project from the vendored template and the export turns it into a zip.
function newProjectPanel() {
  state.selected = null;
  const aside = $('#aside');
  aside.innerHTML = '';

  const kind = document.createElement('div');
  kind.className = 'kind';
  kind.textContent = 'new project';
  aside.appendChild(kind);

  const title = document.createElement('h2');
  title.textContent = 'Start a project';
  aside.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'where';
  hint.textContent =
    'the compiler template, in this tab: main.arc, .gitignore, impl/README.md. Export the zip to keep it.';
  aside.appendChild(hint);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  const row = document.createElement('div');
  row.className = 'row edit';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = 'name';
  const value = document.createElement('span');
  value.className = 'v';
  const input = document.createElement('input');
  input.placeholder = 'todo-list';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'new project name');
  value.appendChild(input);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);

  const files = document.createElement('div');
  files.className = 'note';
  files.textContent = 'will write  <name>/main.arc · <name>/.gitignore · <name>/impl/README.md';
  wrap.appendChild(files);

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'create project';
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);
  aside.appendChild(wrap);
  input.focus();

  const create = async () => {
    const name = input.value.trim();
    if (!name) {
      note.textContent = 'a name, e.g. todo-list';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.textContent = 'arcod template…';
    note.className = 'note pending';
    try {
      const body = await state.backend.newProject({ name });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      state.projectName = body.created;
      clearSelection();
      applyPayload(body.payload);
      fit();
      flash('created ' + body.created + ' · check clean · export zip to keep it');
    } catch (error) {
      note.textContent = 'cannot create it here: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  };
  button.addEventListener('click', create);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') create();
  });
}

// The export is the project as edited, not a fresh template: main.arc is the
// text in the tab. The other two files are the bytes `arcod new` writes, which
// build-site captured from the CLI — the page does not invent them.
async function exportProject() {
  const file = (state.data?.spec ?? 'project.arc').split('/').pop().replace(/\.arc$/, '');
  const name = state.projectName || state.data?.module?.name || file || 'project';
  try {
    const [gitignore, implReadme] = await Promise.all([
      fetchText('scaffold/gitignore.txt'),
      fetchText('scaffold/impl-README.md'),
    ]);
    const files = [
      { path: name + '/main.arc', text: state.backend.text },
      { path: name + '/.gitignore', text: gitignore },
      { path: name + '/impl/README.md', text: implReadme },
    ];
    saveBytes(name + '.zip', zipStore(files), 'application/zip');
    flash('exported ' + name + '.zip · ' + files.length + ' files · unzip, then arcod check');
  } catch (error) {
    banner('Cannot export the project: ' + error.message);
  }
}

async function fetchText(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error('cannot read ' + path + ' (HTTP ' + res.status + ')');
  return res.text();
}

function saveBytes(name, bytes, type) {
  const blob = new Blob([bytes], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function newServicePanel() {
  state.selected = null;
  const aside = $('#aside');
  aside.innerHTML = '';

  const kind = document.createElement('div');
  kind.className = 'kind';
  kind.textContent = 'new service';
  aside.appendChild(kind);

  const title = document.createElement('h2');
  title.textContent = 'Add a service';
  aside.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'where';
  hint.textContent = 'appended after the last service, with one ping operation so it compiles.';
  aside.appendChild(hint);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  const inputs = new Map();
  for (const field of [
    { key: 'name', value: '', placeholder: 'Billing' },
    { key: 'route', value: '', placeholder: 'POST /v1/billing' },
  ]) {
    const row = document.createElement('div');
    row.className = 'row edit';
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = field.key;
    const value = document.createElement('span');
    value.className = 'v';
    const input = document.createElement('input');
    input.value = field.value;
    input.placeholder = field.placeholder;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'new service ' + field.key);
    inputs.set(field.key, input);
    value.appendChild(input);
    row.appendChild(key);
    row.appendChild(value);
    wrap.appendChild(row);
  }

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'create service';
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);
  aside.appendChild(wrap);

  inputs.get('name').addEventListener('input', (event) => {
    const route = inputs.get('route');
    if (!route.dataset.touched) {
      route.value = event.target.value.trim() ? 'POST /v1/' + event.target.value.trim().toLowerCase() : '';
    }
  });
  inputs.get('route').addEventListener('input', (event) => {
    event.target.dataset.touched = '1';
  });

  button.addEventListener('click', async () => {
    const name = inputs.get('name').value.trim();
    if (!name) {
      note.textContent = 'name is required';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.addService({
        name,
        route: inputs.get('route').value.trim(),
        env: state.data.env,
      });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        button.disabled = false;
        return;
      }
      applyPayload(body.payload);
      if (body.added && state.nodeEls.has(body.added)) select(body.added, { scroll: true });
      else clearSelection();
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
      button.disabled = false;
    }
  });
}


// A type has no clauses to splice, but the compiler gives its definition its own
// range. Comments inside that range are the one thing a whole-range replace would
// silently swallow, so such a type is shown read-only with the reason instead of
// being rewritten behind the author's back.
function typeSection(node) {
  const details = node.details || {};
  const definition = String(details.definition ?? '');
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'edit · checked by arcod';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  wrap.className = 'type-def';
  wrap.dataset.field = 'definition';

  const label = document.createElement('div');
  label.className = 'k';
  label.textContent = 'definition';
  wrap.appendChild(label);

  // A record is a block, so the editor is one too: a one-line input would turn
  // the definition into a scroller and hide half of what is being edited.
  const input = document.createElement('textarea');
  input.value = definition;
  input.spellcheck = false;
  input.setAttribute('aria-label', 'type definition');
  input.style.height = Math.min(340, Math.max(76, definition.split('\n').length * 17 + 16)) + 'px';
  wrap.appendChild(input);

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const save = document.createElement('button');
  save.className = 'save';
  save.type = 'button';
  save.textContent = 'save';
  save.disabled = true;
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(save);
  actions.appendChild(note);
  wrap.appendChild(actions);

  if (definition.includes('//')) {
    input.readOnly = true;
    note.textContent = 'comments inside — edit it in your editor, the canvas would drop them';
    box.appendChild(wrap);
    return box;
  }

  input.addEventListener('input', () => {
    save.disabled = input.value.trim() === definition.trim() || input.value.trim() === '';
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !save.disabled) {
      event.preventDefault();
      commit();
    }
  });
  save.addEventListener('click', commit);

  async function commit() {
    if (save.disabled) return;
    save.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.editType({
        nodeId: node.id,
        value: input.value.trim(),
        env: state.data.env,
      });
      if (!body.ok) {
        save.disabled = false;
        note.textContent = body.error || 'edit rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      select(node.id, { scroll: false });
      const fresh = document.querySelector('.type-def[data-field="definition"] .note');
      if (fresh) {
        fresh.textContent = body.changed ? 'saved · check clean' : 'unchanged';
        fresh.className = 'note good';
      }
    } catch (error) {
      save.disabled = false;
      note.textContent = 'cannot reach the backend: ' + error.message;
      note.className = 'note bad';
    }
  }

  box.appendChild(wrap);
  return box;
}

// A rule is one line inside `rules { }`: adding one is an insert before the
// block's closing brace, the same shape as adding an operation.
function addRuleSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'add rule';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  wrap.dataset.form = 'rule';
  const row = document.createElement('div');
  row.className = 'row edit';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = 'rule';
  const value = document.createElement('span');
  value.className = 'v';
  const input = document.createElement('input');
  input.placeholder = 'unique Task.title';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'new rule');
  value.appendChild(input);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'add rule';
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);

  button.addEventListener('click', async () => {
    const rule = input.value.trim();
    if (!rule) {
      note.textContent = 'a rule is required';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.addRule({
        serviceName: String(node.label ?? ''),
        rule,
        env: state.data.env,
      });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      select(node.id, { scroll: false });
      const fresh = document.querySelector('.add-form[data-form="rule"] .note');
      if (fresh && body.added) {
        fresh.textContent = 'added ' + body.added + ' · check clean';
        fresh.className = 'note good';
      }
    } catch (error) {
      note.textContent = 'cannot reach the backend: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  });

  box.appendChild(wrap);
  return box;
}

function addOperationSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'add operation';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';

  const service = String(node.label ?? '');
  const fields = [
    { key: 'name', placeholder: 'archive', value: '' },
    { key: 'route', placeholder: 'POST /v1/tasks/archive', value: 'POST /v1/' + service.toLowerCase() },
    { key: 'returns', placeholder: 'Task', value: 'string' },
  ];

  const inputs = new Map();
  for (const field of fields) {
    const row = document.createElement('div');
    row.className = 'row edit';
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = field.key;
    const value = document.createElement('span');
    value.className = 'v';
    const input = document.createElement('input');
    input.value = field.value;
    input.placeholder = field.placeholder;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'new operation ' + field.key);
    inputs.set(field.key, input);
    value.appendChild(input);
    row.appendChild(key);
    row.appendChild(value);
    wrap.appendChild(row);
  }

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'add operation';
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);

  button.addEventListener('click', async () => {
    const name = inputs.get('name').value.trim();
    if (!name) {
      note.textContent = 'name is required';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.addOp({
        serviceName: service,
        name,
        route: inputs.get('route').value.trim(),
        returns: inputs.get('returns').value.trim(),
        env: state.data.env,
      });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      if (body.added && state.nodeEls.has(body.added)) select(body.added, { scroll: false });
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  });

  box.appendChild(wrap);
  return box;
}

function deleteOperationSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'remove';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'delete operation';
  const note = document.createElement('span');
  note.className = 'note';
  wrap.appendChild(button);
  wrap.appendChild(note);

  let armed = false;
  let timer = null;
  const disarm = () => {
    armed = false;
    button.textContent = 'delete operation';
    button.classList.remove('danger');
  };

  button.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      button.textContent = 'click again to delete';
      button.classList.add('danger');
      timer = setTimeout(disarm, 4000);
      return;
    }
    clearTimeout(timer);
    disarm();
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    const serviceId = node.id.replace(/^(op|job):([^.]+)\..*$/, 'svc:$2');
    try {
      const body = await state.backend.deleteOp({ nodeId: node.id, env: state.data.env });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        // The check refused because examples call this operation. Refusing is
        // right — an example that calls a missing operation is broken — but a
        // delete that can never succeed is not an answer. Offer the whole cut,
        // and name every example it would take with it.
        if (Array.isArray(body.blockedBy) && body.blockedBy.length > 0) {
          offerCascade(wrap, note, node, body.blockedBy);
        }
        return;
      }
      applyPayload(body.payload);
      if (state.nodeEls.has(serviceId)) select(serviceId, { scroll: false });
      else clearSelection();
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  });

  box.appendChild(wrap);
  return box;
}

function offerCascade(wrap, note, node, blocked) {
  note.textContent = 'remove it too: ' + blocked.map((entry) => entry.name).join(', ') + '?';
  const button = document.createElement('button');
  button.className = 'save danger';
  button.type = 'button';
  button.textContent = 'delete ' + blocked.length + ' example' + (blocked.length === 1 ? '' : 's') + ' too';
  button.addEventListener('click', async () => {
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.deleteOp({
        nodeId: node.id,
        env: state.data.env,
        cascade: blocked.map((entry) => entry.name),
      });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      flash('deleted ' + node.id + ' with ' + (body.removedExamples ?? []).length + ' example(s)');
      const serviceId = node.id.replace(/^(op|job):([^.]+)\..*$/, 'svc:$2');
      if (state.nodeEls.has(serviceId)) select(serviceId, { scroll: false });
      else clearSelection();
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    }
  });
  wrap.appendChild(button);
}

// The assertion is the one range of an example that is a single expression.
// `when { }` is a statement list — changing one step means choosing which step,
// so it stays in the text editor and the panel says so instead of guessing.
function exampleThenSection(node, details) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'edit · checked by arcod';
  box.appendChild(heading);

  if (typeof details.then !== 'string') {
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent =
      details.assertions === 1
        ? 'the then block could not be read from here — edit it in your editor'
        : 'this example asserts ' + details.assertions + ' things — which one is "the assertion"? edit then in your editor';
    box.appendChild(note);
    return box;
  }

  const wrap = document.createElement('div');
  wrap.className = 'edit-wrap';
  wrap.dataset.field = 'then';
  const row = document.createElement('div');
  row.className = 'row edit';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = 'then';
  const value = document.createElement('span');
  value.className = 'v';
  const input = document.createElement('input');
  input.value = details.then;
  input.spellcheck = false;
  input.setAttribute('aria-label', 'example assertion');
  const save = document.createElement('button');
  save.className = 'save';
  save.type = 'button';
  save.textContent = 'save';
  save.disabled = true;
  value.appendChild(input);
  value.appendChild(save);
  row.appendChild(key);
  row.appendChild(value);
  wrap.appendChild(row);
  const note = document.createElement('div');
  note.className = 'note';
  wrap.appendChild(note);

  input.addEventListener('input', () => {
    const next = input.value.trim();
    save.disabled = next === '' || next === details.then.trim();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !save.disabled) {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      input.value = details.then;
      save.disabled = true;
    }
  });
  save.addEventListener('click', commit);

  async function commit() {
    if (save.disabled) return;
    save.disabled = true;
    input.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.editExample({
        nodeId: node.id,
        value: input.value.trim(),
        env: state.data.env,
      });
      if (!body.ok) {
        input.disabled = false;
        save.disabled = false;
        note.textContent = body.error || 'edit rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      select(node.id, { scroll: false });
      const fresh = document.querySelector('.edit-wrap[data-field="then"] .note');
      if (fresh) {
        fresh.textContent = body.changed ? 'saved · ' + changeText(body.before, body.after) : 'unchanged';
        fresh.className = 'note good';
      }
    } catch (error) {
      input.disabled = false;
      save.disabled = false;
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    }
  }

  box.appendChild(wrap);
  return box;
}

function deleteExampleSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'remove';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'delete example';
  const note = document.createElement('span');
  note.className = 'note';
  wrap.appendChild(button);
  wrap.appendChild(note);

  let armed = false;
  let timer = null;
  const disarm = () => {
    armed = false;
    button.textContent = 'delete example';
    button.classList.remove('danger');
  };

  button.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      button.textContent = 'click again to delete';
      button.classList.add('danger');
      timer = setTimeout(disarm, 4000);
      return;
    }
    clearTimeout(timer);
    disarm();
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    const serviceId = node.id.replace(/^example:([^.]+)\..*$/, 'svc:$1');
    try {
      const body = await state.backend.deleteExample({ nodeId: node.id, env: state.data.env });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      if (state.nodeEls.has(serviceId)) select(serviceId, { scroll: false });
      else clearSelection();
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  });

  box.appendChild(wrap);
  return box;
}

// Examples belong to the service, so the list lives on the service panel: the
// tests of a service are part of reading it, not a separate screen.
function examplesSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  const mine = state.graph.nodes.filter((n) => n.kind === 'example' && n.group === node.id);
  heading.textContent = 'examples · ' + mine.length;
  box.appendChild(heading);
  if (mine.length === 0) {
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = 'none yet — the compiler template makes a spec with none, and nothing breaks until you add one';
    box.appendChild(note);
    return box;
  }
  for (const example of mine) {
    const button = document.createElement('button');
    button.className = 'link';
    button.innerHTML =
      '<span class="dot" style="background:' +
      colorFor(example) +
      '"></span><span>' +
      escape(example.label) +
      '</span><span class="tag">' +
      escape(example.sub || 'example') +
      '</span>';
    button.addEventListener('click', () => select(example.id));
    box.appendChild(button);
  }
  return box;
}

function addExampleSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'add example';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  wrap.className = 'add-form';

  const nameRow = document.createElement('div');
  nameRow.className = 'row edit';
  const nameKey = document.createElement('span');
  nameKey.className = 'k';
  nameKey.textContent = 'name';
  const nameValue = document.createElement('span');
  nameValue.className = 'v';
  const nameInput = document.createElement('input');
  nameInput.placeholder = 'rejects_empty_title';
  nameInput.spellcheck = false;
  nameInput.setAttribute('aria-label', 'new example name');
  nameValue.appendChild(nameInput);
  nameRow.appendChild(nameKey);
  nameRow.appendChild(nameValue);
  wrap.appendChild(nameRow);

  const callRow = document.createElement('div');
  callRow.className = 'row edit';
  const callKey = document.createElement('span');
  callKey.className = 'k';
  callKey.textContent = 'call';
  const callValue = document.createElement('span');
  callValue.className = 'v';
  const callSelect = document.createElement('select');
  callSelect.setAttribute('aria-label', 'operation the new example calls');
  const ops = state.graph.nodes.filter((n) => (n.kind === 'op' || n.kind === 'job') && n.group === node.id);
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = 'nothing — an empty example';
  callSelect.appendChild(empty);
  for (const op of ops) {
    const option = document.createElement('option');
    option.value = op.label;
    option.textContent = op.label;
    callSelect.appendChild(option);
  }
  callValue.appendChild(callSelect);
  callRow.appendChild(callKey);
  callRow.appendChild(callValue);
  wrap.appendChild(callRow);

  const actions = document.createElement('div');
  actions.className = 'add-actions';
  const button = document.createElement('button');
  button.className = 'save';
  button.type = 'button';
  button.textContent = 'add example';
  const note = document.createElement('span');
  note.className = 'note';
  actions.appendChild(button);
  actions.appendChild(note);
  wrap.appendChild(actions);

  button.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    if (!name) {
      note.textContent = 'name is required';
      note.className = 'note bad';
      return;
    }
    button.disabled = true;
    note.textContent = 'arcod check…';
    note.className = 'note pending';
    try {
      const body = await state.backend.addExample({
        serviceName: node.label,
        name,
        op: callSelect.value || null,
        env: state.data.env,
      });
      if (!body.ok) {
        note.textContent = body.error || 'rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      if (body.added && state.nodeEls.has(body.added)) select(body.added, { scroll: false });
      flash('added ' + name + ' · check clean');
    } catch (error) {
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    } finally {
      button.disabled = false;
    }
  });

  box.appendChild(wrap);
  return box;
}

// Rules are removed one at a time, and only after a second click: a rule is a
// one-line statement, so the whole line goes — which is what makes add-then-
// delete restore the file byte for byte.
function rulesSection(node) {
  const box = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = 'rules · click to remove';
  box.appendChild(heading);

  const wrap = document.createElement('div');
  const note = document.createElement('span');
  note.className = 'note';
  let armed = null;
  let timer = null;

  const disarm = () => {
    if (armed) {
      armed.classList.remove('danger');
      armed.textContent = armed.dataset.rule;
    }
    armed = null;
  };

  // An invariant body is an expression and an atomic body is a step list; a
  // unique or an index rule has no body, so it only gets the chip.
  for (const info of node.details.ruleBodies ?? []) {
    if (info.body == null) continue;
    wrap.appendChild(ruleBodyRow(node, info));
  }

  for (const rule of node.details.rules) {
    const chip = document.createElement('button');
    chip.className = 'chip chip-button';
    chip.type = 'button';
    chip.dataset.rule = rule;
    chip.textContent = rule;
    chip.addEventListener('click', async () => {
      if (armed !== chip) {
        disarm();
        clearTimeout(timer);
        armed = chip;
        chip.classList.add('danger');
        chip.textContent = 'remove "' + rule + '"?';
        timer = setTimeout(disarm, 4000);
        return;
      }
      clearTimeout(timer);
      disarm();
      chip.disabled = true;
      note.textContent = 'arcod check…';
      note.className = 'note pending';
      try {
        const body = await state.backend.deleteRule({
          serviceName: node.id.replace(/^svc:/, ''),
          rule,
          env: state.data.env,
        });
        if (!body.ok) {
          note.textContent = body.error || 'rejected';
          note.className = 'note bad';
          chip.disabled = false;
          return;
        }
        applyPayload(body.payload);
        if (state.nodeEls.has(node.id)) select(node.id, { scroll: false });
      } catch (error) {
        note.textContent = 'cannot reach the server: ' + error.message;
        note.className = 'note bad';
        chip.disabled = false;
      }
    });
    wrap.appendChild(chip);
  }
  box.appendChild(wrap);
  box.appendChild(note);
  return box;
}

// `before → after` for one value, trimmed from the left so the end of a long
// expression — the part that differs — stays visible.
function changeText(before, after) {
  if (before == null || after == null) return 'check clean';
  const clip = (text) => {
    const value = String(text);
    return value.length > 60 ? '…' + value.slice(-58) : value;
  };
  return clip(before) + ' → ' + clip(after);
}

function ruleBodyRow(node, info) {
  const box = document.createElement('div');
  box.className = 'edit-wrap';
  box.dataset.field = 'rule-body';
  box.dataset.rule = info.label;

  const row = document.createElement('div');
  row.className = 'row edit wide';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = info.kind === 'atomic' ? info.name + ' { }' : info.name;
  const value = document.createElement('span');
  value.className = 'v';

  const input = document.createElement('input');
  input.className = 'expr-input';
  input.spellcheck = false;
  input.value = info.body;
  input.setAttribute('aria-label', info.kind + ' ' + info.name);
  input.placeholder = info.kind === 'atomic' ? 'get; del' : 'once(read, by: id, else: Gone)';

  const save = document.createElement('button');
  save.className = 'save';
  save.type = 'button';
  save.textContent = 'save';
  save.disabled = true;

  const note = document.createElement('div');
  note.className = 'note';

  value.appendChild(input);
  value.appendChild(save);
  row.appendChild(key);
  row.appendChild(value);
  box.appendChild(row);
  box.appendChild(note);

  const refresh = () => {
    const current = input.value.trim();
    const dirty = current !== info.body.trim();
    save.disabled = !current || !dirty;
    note.className = 'note';
    if (!current) {
      note.className = 'note bad';
      note.textContent = info.kind === 'atomic' ? 'an atomic block needs at least one step' : 'an invariant needs an expression';
      return;
    }
    note.textContent = dirty ? 'will write  ' + (info.kind === 'atomic' ? '{ ' + current + ' }' : current) : '';
  };

  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !save.disabled) {
      event.preventDefault();
      commit(input.value.trim());
    } else if (event.key === 'Escape') {
      input.value = info.body;
      refresh();
    }
  });
  save.addEventListener('click', () => commit(input.value.trim()));

  async function commit(next) {
    save.disabled = true;
    input.disabled = true;
    note.className = 'note pending';
    note.textContent = 'arcod check…';
    try {
      const body = await state.backend.editRule({
        serviceName: node.id.replace(/^svc:/, ''),
        rule: info.label,
        value: next,
        env: state.data.env,
      });
      if (!body.ok) {
        input.disabled = false;
        save.disabled = false;
        note.textContent = body.error || 'edit rejected';
        note.className = 'note bad';
        return;
      }
      applyPayload(body.payload);
      select(node.id, { scroll: false });
      const fresh = document.querySelector('.edit-wrap[data-rule="' + info.label + '"] .note');
      if (fresh) {
        fresh.textContent = body.changed ? 'saved · ' + changeText(body.before, body.after) : 'unchanged';
        fresh.className = 'note good';
      }
    } catch (error) {
      input.disabled = false;
      save.disabled = false;
      note.textContent = 'cannot reach the server: ' + error.message;
      note.className = 'note bad';
    }
  }

  refresh();
  return box;
}

function section(heading, nodes) {
  const box = document.createElement('section');
  const h = document.createElement('h3');
  h.textContent = heading;
  box.appendChild(h);
  for (const n of nodes) box.appendChild(n);
  return box;
}

function row(key, value) {
  const div = document.createElement('div');
  div.className = 'row';
  div.innerHTML = '<span class="k">' + escape(key) + '</span><span class="v">' + escape(value) + '</span>';
  return div;
}

function rowHtml(key, html) {
  const div = document.createElement('div');
  div.className = 'row';
  div.innerHTML = '<span class="k">' + escape(key) + '</span><span class="v">' + html + '</span>';
  return div;
}

function chips(values) {
  return values.map((v) => '<span class="chip">' + escape(v) + '</span>').join('');
}

function sourceExcerpt(node) {
  const file = state.data.files.find((f) => sameFile(f.path, node.file)) || state.data.files[0];
  if (!file || !file.text || !node.loc) return null;
  const lines = file.text.split('\n');
  const from = Math.max(1, node.loc.line - 4);
  const to = Math.min(lines.length, (node.loc.endLine || node.loc.line) + 3);
  const html = [];
  for (let i = from; i <= to; i += 1) {
    const inNode = i >= node.loc.line && i <= (node.loc.endLine || node.loc.line);
    const text = escape(lines[i - 1]);
    html.push(
      (inNode ? '<span class="hl">' : '<span>') +
        '<span class="ln">' + i + '</span>' + text + '</span>',
    );
  }
  const pre = document.createElement('pre');
  pre.className = 'source';
  pre.innerHTML = html.join('');
  return pre;
}

// --------------------------------------------------------------------- helpers
function banner(text, tone = 'info') {
  const el = $('#banner');
  el.textContent = text;
  el.classList.remove('warn', 'error');
  el.classList.add('show');
  if (tone !== 'info') el.classList.add(tone);
}

function shortPath(file) {
  if (!file) return '';
  const parts = String(file).split('/');
  return parts.slice(-2).join('/');
}

function sameFile(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith(b) || b.endsWith(a);
}

function escape(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
