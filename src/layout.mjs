// Swimlane layout: lanes are services/workflows, columns are kinds. Left to
// right reads as the deploy/call direction — a service owns its operations, an
// operation reaches a capability, a capability is bound to a provider — so the
// picture survives being looked at without a legend. Deterministic, no deps.

export const NODE = {
  w: 216,
  h: 62,
  gapX: 60,
  gapY: 18,
  pad: 16,
  laneGap: 26,
  railGap: 52,
  head: 26,
  subGap: 22,
  maxRows: 8,
};

// A column per kind, not per dependency distance: a rank by kind cannot be
// fooled by a cycle. A compensation edge points left and is supposed to.
const COLUMN = {
  ui: 0,
  service: 1,
  op: 2,
  job: 2,
  saga: 3,
  step: 4,
  // An example is not deploy flow: it is the service's own test, and it stands
  // at the far end of its lane, to the right of what it calls.
  example: 4,
  capability: 5,
  provider: 6,
  external: 6,
  type: 7,
};

const RAIL_FROM = 5;
const LANE_COLUMNS = 5;
// Capabilities, providers and types are references, not flow. Three quarters of
// the edges in a real module are one of these — 83 of 95 in the trip sample —
// and drawing them all the time is what makes the picture unreadable. They are
// their own layer: off by default, one click away.
const RAILED = new Set(['capability', 'provider', 'type']);
const RAIL_TITLE = { 5: 'capabilities', 6: 'infrastructure', 7: 'types' };

export function layoutGraph(graph, opts = {}) {
  const refs = opts.refs === true;
  // Kinds the caller asked not to draw. A hidden node is not deleted from the
  // model — it is absent from the picture, and every edge into it goes with it,
  // so the lanes close up instead of leaving holes.
  const hide = opts.hide instanceof Set ? opts.hide : new Set(opts.hide ?? []);
  const nodes = graph.nodes
    .filter((node) => (refs || !RAILED.has(node.kind)) && !hide.has(node.kind))
    .map((node) => ({ ...node, column: COLUMN[node.kind] ?? 6 }));
  const lanes = [];
  const laneIndex = new Map();

  // A lane is a declared group (service, workflow); a node without one joins a
  // lane of its own kind, so a stray ui or op still lands somewhere sensible.
  const laneOf = (node) => {
    const key = node.group ?? 'kind:' + node.kind;
    if (!laneIndex.has(key)) {
      laneIndex.set(key, lanes.length);
      lanes.push({ key, group: (graph.groups ?? []).find((g) => g.id === key) ?? null, nodes: [] });
    }
    return laneIndex.get(key);
  };

  const railed = [];
  for (const node of nodes) {
    if (RAILED.has(node.kind)) {
      railed.push(node);
      continue;
    }
    lanes[laneOf(node)].nodes.push(node);
  }

  // Bands follow the first column they own, so a ui lane leads instead of
  // hanging at the bottom of the picture.
  const usedLanes = lanes
    .filter((lane) => lane.nodes.length > 0)
    .sort(
      (a, b) =>
        Math.min(...a.nodes.map((n) => n.column)) - Math.min(...b.nodes.map((n) => n.column)) ||
        lanes.indexOf(a) - lanes.indexOf(b),
    );

  // A lane column longer than maxRows wraps into sub-columns: fourteen
  // operations should make a wide lane, not a two-metre one.
  let maxSubColumns = 0;
  const laneSubColumns = new Map();
  for (const lane of usedLanes) {
    lane.columns = [];
    for (let column = 0; column < LANE_COLUMNS; column += 1) {
      const list = lane.nodes.filter((n) => n.column === column);
      if (list.length === 0) continue;
      const subColumns = Math.ceil(list.length / NODE.maxRows);
      list.forEach((node, i) => {
        node.subColumn = Math.floor(i / NODE.maxRows);
        node.row = i % NODE.maxRows;
      });
      lane.columns.push({ column, subColumns, rows: Math.min(list.length, NODE.maxRows) });
      laneSubColumns.set(lane.key + ':' + column, subColumns);
      maxSubColumns = Math.max(maxSubColumns, subColumns);
    }
  }
  void maxSubColumns;

  for (const lane of usedLanes) {
    const rows = Math.max(...lane.columns.map((c) => c.rows));
    lane.height = rows * NODE.h + Math.max(0, rows - 1) * NODE.gapY;
  }

  const stackedHeight =
    usedLanes.reduce((sum, lane) => sum + lane.height, 0) + Math.max(0, usedLanes.length - 1) * NODE.laneGap;

  const railColumns = [...new Set(railed.map((n) => n.column))].sort((a, b) => a - b);
  const tallestRail = Math.max(1, ...railColumns.map((c) => railed.filter((n) => n.column === c).length));
  const railHeight = Math.max(stackedHeight, tallestRail * NODE.h + (tallestRail - 1) * NODE.gapY);

  // ---- lane placement: one vertical band per lane, columns left to right
  let y = 0;
  for (const lane of usedLanes) {
    for (const entry of lane.columns) {
      const columnNodes = lane.nodes.filter((n) => n.column === entry.column);
      const block = entry.rows * NODE.h + Math.max(0, entry.rows - 1) * NODE.gapY;
      const offset = (lane.height - block) / 2;
      for (const node of columnNodes) {
        node.y = y + offset + node.row * (NODE.h + NODE.gapY);
        node.w = NODE.w;
        node.h = NODE.h;
      }
    }
    lane.y = y;
    lane.h = lane.height;
    y += lane.height + NODE.laneGap;
  }

  // ---- rail placement: ordered by the lanes each rail node actually serves,
  // so a capability used by the first lane sits next to it instead of crossing
  // the whole picture.
  const yOf = new Map(nodes.map((node) => [node.id, node.y]));
  const neighbours = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of graph.edges) {
    neighbours.get(edge.from)?.push(edge.to);
    neighbours.get(edge.to)?.push(edge.from);
  }
  const barycenter = (node) => {
    const ys = (neighbours.get(node.id) ?? []).map((id) => yOf.get(id)).filter((value) => value != null);
    return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Number.MAX_SAFE_INTEGER;
  };

  const headers = [];
  for (const column of railColumns) {
    const columnNodes = railed.filter((n) => n.column === column);
    columnNodes.sort((a, b) => barycenter(a) - barycenter(b) || nodes.indexOf(a) - nodes.indexOf(b));
    const step = columnNodes.length > 1 ? (railHeight - NODE.h) / (columnNodes.length - 1) : 0;
    columnNodes.forEach((node, i) => {
      node.y = NODE.head + (columnNodes.length > 1 ? step * i : (railHeight - NODE.h) / 2);
      node.w = NODE.w;
      node.h = NODE.h;
    });
    if (RAIL_TITLE[column]) headers.push({ column, label: RAIL_TITLE[column] });
  }

  // ---- column x: only the columns that hold a node take space, and a wrapped
  // column is as wide as its widest lane needs it to be.
  const usedColumns = [...new Set(nodes.map((n) => n.column))].sort((a, b) => a - b);
  const widthOf = new Map();
  for (const column of usedColumns) {
    let subColumns = 1;
    for (const lane of usedLanes) subColumns = Math.max(subColumns, laneSubColumns.get(lane.key + ':' + column) ?? 0);
    widthOf.set(column, NODE.w + (subColumns - 1) * (NODE.w + NODE.subGap));
  }

  const xOf = new Map();
  let x = 0;
  for (const column of usedColumns) {
    xOf.set(column, x);
    x += widthOf.get(column) + (column >= RAIL_FROM ? NODE.railGap : NODE.gapX);
  }
  for (const node of nodes) {
    node.x = xOf.get(node.column) ?? 0;
    if (node.subColumn) node.x += node.subColumn * (NODE.w + NODE.subGap);
  }
  for (const node of nodes) node.y += NODE.pad;

  const height = Math.max(railHeight + NODE.head, stackedHeight) + NODE.pad * 2;

  const groups = usedLanes
    .filter((lane) => lane.group)
    .map((lane) => {
      const minX = Math.min(...lane.nodes.map((n) => n.x));
      const maxX = Math.max(...lane.nodes.map((n) => n.x + n.w));
      const minY = Math.min(...lane.nodes.map((n) => n.y));
      const maxY = Math.max(...lane.nodes.map((n) => n.y + n.h));
      return {
        ...lane.group,
        x: minX - NODE.pad,
        y: minY - NODE.pad,
        w: maxX - minX + NODE.pad * 2,
        h: maxY - minY + NODE.pad * 2,
        members: lane.nodes.map((n) => n.id),
      };
    });

  const width = Math.max(0, ...nodes.map((n) => n.x + n.w)) + NODE.pad * 2;
  return {
    nodes,
    edges: graph.edges.filter(
      (edge) => nodes.some((n) => n.id === edge.from) && nodes.some((n) => n.id === edge.to),
    ),
    groups,
    headers: headers.map((header) => ({ ...header, x: xOf.get(header.column), y: 20, w: widthOf.get(header.column) })),
    width,
    height: Math.max(height, 200),
  };
}

export function fitScale(svgWidth, svgHeight, graphWidth, graphHeight) {
  return Math.min(svgWidth / graphWidth, svgHeight / graphHeight, 1.4);
}
