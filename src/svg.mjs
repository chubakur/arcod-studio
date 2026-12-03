// One renderer for two consumers: the browser injects this string, and the CLI
// writes it to a .svg for a README or a review comment. Same layout, same pixels.

const KIND_COLOR = {
  service: '#7c9cff',
  op: '#63d2a0',
  job: '#f0b354',
  saga: '#c58bff',
  workflow: '#ff8ab3',
  step: '#9aa4b2',
  capability: '#4fd1e0',
  provider: '#a3e635',
  external: '#8b93a7',
  ui: '#ffb02e',
  example: '#d4a373',
  type: '#6b7280',
};

const EDGE_COLOR = {
  uses: '#4fd1e0',
  bind: '#a3e635',
  effect: '#7c9cff',
  runs: '#c58bff',
  seq: '#5b6272',
  calls: '#63d2a0',
  compensate: '#ff8ab3',
  needs: '#9aa4b2',
  'ui-uses': '#ffb02e',
  example: '#d4a373',
  type: '#6b7280',
};

const KIND_LABEL = {
  service: 'service',
  op: 'operation',
  job: 'job',
  saga: 'saga',
  workflow: 'workflow',
  step: 'step',
  capability: 'capability',
  provider: 'provider',
  external: 'external',
  ui: 'ui',
  example: 'example',
  type: 'type',
};

// Edges that carry flow and edges that carry references are two different
// questions. Flow answers "who runs when"; references answer "what touches
// what". Drawing both at the same weight is what turns a module into spaghetti.
export const REF_EDGES = new Set(['uses', 'bind', 'effect', 'type']);

// How much ink each edge class gets at rest. Flow is the story; references are
// context. The numbers matter more than they look: video-platform has 21 effect
// wires and no flow edges at all, so at full weight the module drowns in its own
// plumbing. A reference you can follow beats a reference you cannot see — hence
// the hover focus in the canvas, which restores full weight on demand.
export const EDGE_STYLE = {
  uses: { width: 1, opacity: 0.45, dash: null },
  bind: { width: 1, opacity: 0.5, dash: null },
  effect: { width: 0.9, opacity: 0.32, dash: '2 4' },
  type: { width: 0.8, opacity: 0.2, dash: '1 6' },
  compensate: { width: 1.6, opacity: 0.85, dash: '6 4' },
  // A test relation, not a deploy step: drawn, but never at flow weight.
  example: { width: 1, opacity: 0.42, dash: '3 5' },
};

const FLOW_STYLE = { width: 1.6, opacity: 0.85, dash: null };

export function edgeStyle(kind) {
  if (REF_EDGES.has(kind)) return EDGE_STYLE[kind] ?? EDGE_STYLE.uses;
  return EDGE_STYLE[kind] ?? FLOW_STYLE;
}

export function colorFor(node) {
  return KIND_COLOR[node.kind] ?? '#8b93a7';
}

export function edgeColor(kind) {
  return EDGE_COLOR[kind] ?? '#5b6272';
}

export function kindLabel(kind) {
  return KIND_LABEL[kind] ?? kind;
}

export function renderSvg(graph, layout, options = {}) {
  const { width, height } = layout;
  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" class="arcod-graph" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif">`,
  );
  parts.push('<defs>');
  for (const [kind, color] of Object.entries(EDGE_COLOR)) {
    parts.push(
      `<marker id="arrow-${kind}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" fill="${color}"/></marker>`,
    );
  }
  parts.push('</defs>');
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${options.background ?? 'transparent'}"/>`);

  parts.push('<g class="groups">');
  for (const group of layout.groups ?? []) {
    const color = group.kind === 'workflow' ? '#ff8ab3' : '#7c9cff';
    parts.push(
      `<g class="group" data-group="${esc(group.id)}"><rect x="${group.x}" y="${group.y}" width="${group.w}" height="${group.h}" rx="14" fill="${color}0d" stroke="${color}55" stroke-width="1.2"/><text x="${group.x + 14}" y="${group.y + 16}" fill="${color}cc" font-size="10" letter-spacing="1.4" font-weight="600">${esc(group.name.toUpperCase())}</text></g>`,
    );
  }
  parts.push('</g>');

  parts.push('<g class="headers">');
  for (const header of layout.headers ?? []) {
    parts.push(
      `<text x="${header.x + 2}" y="${header.y}" fill="#5b6272" font-size="9.5" letter-spacing="1.3" font-weight="600">${esc(header.label.toUpperCase())}</text>`,
    );
  }
  parts.push('</g>');

  parts.push('<g class="edges">');
  const refs = options.refs === true;
  // Labels stack per destination so two bindings into the same provider do not
  // print on top of each other.
  const stack = new Map();
  const seen = new Map();
  // An alias is printed once per capability, not once per wire that carries it:
  // \"store\" on the service's use edge and \"store\" again on each provider
  // binding is the same word three times in one corridor.
  const capLabels = new Map();
  for (const edge of layout.edges) {
    if (edge.kind !== 'uses' || !edge.label) continue;
    if (!capLabels.has(edge.to)) capLabels.set(edge.to, new Set());
    capLabels.get(edge.to).add(edge.label);
  }
  // A funnel is what makes a reference layer unreadable: twenty wires arriving
  // at one point on a box look like a stain. Spreading the arrival over the
  // target's edge turns the same fan into a comb you can count.
  const arrivals = new Map();
  for (const edge of layout.edges) {
    if (!REF_EDGES.has(edge.kind)) continue;
    if (!arrivals.has(edge.to)) arrivals.set(edge.to, []);
    arrivals.get(edge.to).push(edge.id);
  }
  const redundant = (edge) =>
    edge.kind === 'bind' && (capLabels.get(edge.from) ?? new Set()).has(edge.label);
  for (const edge of layout.edges) {
    if (!LABELLED.has(edge.kind) || !edge.label || redundant(edge)) continue;
    stack.set(edge.to, (stack.get(edge.to) ?? 0) + 1);
  }
  for (const edge of layout.edges) {
    if (!refs && REF_EDGES.has(edge.kind)) continue;
    const path = edgePath(edge, layout, arrivalOffset(edge, layout, arrivals, refs));
    if (!path) continue;
    const color = edgeColor(edge.kind);
    const flow = !REF_EDGES.has(edge.kind);
    const style = edgeStyle(edge.kind);
    const dash = style.dash ? ` stroke-dasharray="${style.dash}"` : '';
    // A 3px arrowhead on a 0.8px dotted line is a smudge, not a direction: type
    // references carry their meaning in the label, so they go without a marker.
    const marker =
      edge.kind === 'type'
        ? ''
        : ` marker-end="url(#arrow-${EDGE_COLOR[edge.kind] ? edge.kind : 'uses'})"`;
    let label = '';
    if (LABELLED.has(edge.kind) && edge.label && !redundant(edge)) {
      const index = seen.get(edge.to) ?? 0;
      seen.set(edge.to, index + 1);
      label = edgeLabel(edge, layout, color, index, stack.get(edge.to) ?? 1);
    }
    // data-from/data-to are what the canvas dims by; matching edges by geometry
    // lit up the wrong wires whenever two nodes shared one.
    parts.push(
      `<g class="edge kind-${edge.kind}${flow ? ' flow' : ' ref'}" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}" data-kind="${esc(edge.kind)}"><path d="${path}" fill="none" stroke="${color}" stroke-width="${style.width}" stroke-opacity="${style.opacity}"${dash}${marker}><title>${esc(edge.kind + (edge.label ? ' · ' + edge.label : ''))}</title></path>${label}</g>`,
    );
  }
  parts.push('</g>');

  parts.push('<g class="nodes">');
  for (const node of layout.nodes) {
    parts.push(nodeSvg(node));
  }
  parts.push('</g>');
  parts.push('</svg>');
  return parts.join('');
}

function nodeSvg(node) {
  const color = colorFor(node);
  // A node carrying only warnings is amber, not red: the badge is a severity
  // signal and a spec with warnings still builds.
  const hasError = (node.diagnostics ?? []).some((d) => d.severity === 'error');
  const badge = node.diagnostics?.length
    ? `<circle cx="${node.w - 12}" cy="12" r="7" fill="${hasError ? '#ff5f5f' : '#f0b354'}"/><text x="${node.w - 12}" y="15.5" text-anchor="middle" font-size="9" font-weight="700" fill="#0b0d13">${node.diagnostics.length}</text>`
    : '';
  const sub = node.sub ? truncate(node.sub, 28) : '';
  return [
    `<g class="node kind-${node.kind}" data-node="${esc(node.id)}" transform="translate(${node.x},${node.y})">`,
    `<title>${esc(kindLabel(node.kind) + ' · ' + node.label + (node.sub ? ' · ' + node.sub : ''))}</title>`,
    `<rect width="${node.w}" height="${node.h}" rx="10" fill="#171a23" stroke="${color}88" stroke-width="1.3"/>`,
    `<rect width="4" height="${node.h}" rx="2" fill="${color}"/>`,
    `<text x="16" y="26" fill="#e8ebf2" font-size="13" font-weight="600">${esc(truncate(node.label, 24))}</text>`,
    `<text x="16" y="45" fill="#8b93a7" font-size="10.5">${esc(sub)}</text>`,
    badge,
    '</g>',
  ].join('');
}

// The label goes where the wire passes closest to its destination column: the
// middle of the corridor is where a bundle of references converges, and a name
// printed in the middle of a fan is a name nobody reads.
const LABELLED = new Set(['uses', 'bind']);

function edgeLabel(edge, layout, color, index = 0, count = 1) {
  const s = layout.nodes.find((n) => n.id === edge.from);
  const t = layout.nodes.find((n) => n.id === edge.to);
  if (!s || !t) return '';
  const midY = (s.y + s.h / 2 + t.y + t.h / 2) / 2;
  const y = midY + (index - (count - 1) / 2) * 12;
  const x = (s.x + s.w + t.x) / 2;
  return `<text class="edge-label" x="${x}" y="${y + 3}" text-anchor="middle" font-size="9.5" fill="${color}" fill-opacity="0.95" paint-order="stroke" stroke="#0f1117" stroke-width="3.5" stroke-linejoin="round">${esc(truncate(edge.label, 16))}</text>`;
}

// Where a reference wire meets its target: never the same spot twice if the
// box has room to spread out.
function arrivalOffset(edge, layout, arrivals) {
  const target = layout.nodes.find((n) => n.id === edge.to);
  const peers = arrivals.get(edge.to);
  if (!target || !peers || peers.length < 2) return 0;
  const index = peers.indexOf(edge.id);
  const room = Math.min(target.h - 18, (peers.length - 1) * 9);
  const step = peers.length > 1 ? room / (peers.length - 1) : 0;
  return (index - (peers.length - 1) / 2) * step;
}

export function edgePath(edge, layout, offset = 0) {
  const s = layout.nodes.find((n) => n.id === edge.from);
  const t = layout.nodes.find((n) => n.id === edge.to);
  if (!s || !t) return null;
  const sy = s.y + s.h / 2;
  const ty = t.y + t.h / 2 + offset;
  if (t.x >= s.x + s.w) {
    const sx = s.x + s.w;
    const tx = t.x;
    const dx = Math.max(36, (tx - sx) * 0.45);
    return `M ${r(sx)} ${r(sy)} C ${r(sx + dx)} ${r(sy)}, ${r(tx - dx)} ${r(ty)}, ${r(tx)} ${r(ty)}`;
  }
  // Back edge (a compensation, a step calling an earlier op): leave to the
  // right, dip under both boxes and come back in from the left, so it cannot be
  // mistaken for a forward dependency.
  const sx = s.x + s.w;
  const tx = t.x + t.w;
  const under = Math.max(s.y + s.h, t.y + t.h) + 26;
  return `M ${r(sx)} ${r(sy)} C ${r(sx + 34)} ${r(sy)}, ${r(sx + 34)} ${r(under)}, ${r(sx + 68)} ${r(under)} L ${r(tx - 68)} ${r(under)} C ${r(tx - 34)} ${r(under)}, ${r(tx - 34)} ${r(ty)}, ${r(tx)} ${r(ty)}`;
}

function r(n) {
  return Math.round(n * 10) / 10;
}

function truncate(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

export function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
