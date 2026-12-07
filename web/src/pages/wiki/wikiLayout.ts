export interface LayoutNode {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface LayoutEdge {
  readonly a: string;
  readonly b: string;
}

export interface NetworkLayout {
  readonly positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly width: number;
  readonly height: number;
}

export const LAYOUT_MAX = 300;
const MARGIN = 24;
const GAP = 14;
const ROW_GAP = 12;
const SPRING = 170;
const BOX_RATIO = 1.3;

const cache = new Map<string, NetworkLayout>();

function hash(text: string): number {
  let h = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    h ^= text.charCodeAt(index);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function random(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function layoutKey(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): string {
  const n = [...nodes].sort((a, b) => (a.id < b.id ? -1 : 1)).map((node) => `${node.id}:${node.width}x${node.height}`);
  const e = edges.map((edge) => (edge.a < edge.b ? `${edge.a}-${edge.b}` : `${edge.b}-${edge.a}`)).sort();
  return `${n.join(',')}|${e.join(',')}`;
}

interface Body {
  readonly node: LayoutNode;
  x: number;
  y: number;
}

function separate(bodies: Body[]): void {
  for (let round = 0; round < 40; round += 1) {
    let moved = false;
    for (let i = 0; i < bodies.length; i += 1) {
      for (let j = i + 1; j < bodies.length; j += 1) {
        const a = bodies[i]!;
        const b = bodies[j]!;
        const ox = (a.node.width + b.node.width) / 2 + GAP - Math.abs(a.x - b.x);
        const oy = (a.node.height + b.node.height) / 2 + GAP - Math.abs(a.y - b.y);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        if (ox < oy) {
          const push = (ox / 2) * (a.x <= b.x ? -1 : 1);
          a.x += push;
          b.x -= push;
        } else {
          const push = (oy / 2) * (a.y <= b.y ? -1 : 1);
          a.y += push;
          b.y -= push;
        }
      }
    }
    if (!moved) break;
  }
}

function forceLayout(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], seed: number): Body[] {
  const next = random(seed);
  const sorted = [...nodes].sort((a, b) => (a.id < b.id ? -1 : 1));
  const radius = SPRING * Math.sqrt(sorted.length) * 0.6;
  const bodies: Body[] = sorted.map((node, index) => {
    const angle = (index / sorted.length) * Math.PI * 2 + next() * 0.5;
    const r = radius * (0.5 + next() * 0.5);
    return { node, x: Math.cos(angle) * r, y: Math.sin(angle) * r };
  });
  const index = new Map(bodies.map((body, i) => [body.node.id, i]));
  const springs = edges
    .map((edge) => [index.get(edge.a), index.get(edge.b)] as const)
    .filter((pair): pair is readonly [number, number] => pair[0] !== undefined && pair[1] !== undefined)
    .map(([i, j]) => (i < j ? ([i, j] as const) : ([j, i] as const)))
    .sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const iterations = bodies.length > 150 ? 120 : 300;
  let temperature = SPRING;
  for (let step = 0; step < iterations; step += 1) {
    const dx = new Float64Array(bodies.length);
    const dy = new Float64Array(bodies.length);
    for (let i = 0; i < bodies.length; i += 1) {
      for (let j = i + 1; j < bodies.length; j += 1) {
        let x = bodies[i]!.x - bodies[j]!.x;
        let y = bodies[i]!.y - bodies[j]!.y;
        if (x === 0 && y === 0) {
          x = next() - 0.5;
          y = next() - 0.5;
        }
        const distance = Math.max(1, Math.hypot(x, y));
        const force = (SPRING * SPRING) / distance;
        dx[i]! += (x / distance) * force;
        dy[i]! += (y / distance) * force;
        dx[j]! -= (x / distance) * force;
        dy[j]! -= (y / distance) * force;
      }
    }
    for (const [i, j] of springs) {
      const x = bodies[i]!.x - bodies[j]!.x;
      const y = bodies[i]!.y - bodies[j]!.y;
      const distance = Math.max(1, Math.hypot(x, y));
      const force = (distance * distance) / SPRING;
      dx[i]! -= (x / distance) * force;
      dy[i]! -= (y / distance) * force;
      dx[j]! += (x / distance) * force;
      dy[j]! += (y / distance) * force;
    }
    for (let i = 0; i < bodies.length; i += 1) {
      const body = bodies[i]!;
      const fx = dx[i]! - body.x * 0.05;
      const fy = dy[i]! - body.y * 0.05;
      const length = Math.max(1e-9, Math.hypot(fx, fy));
      const move = Math.min(length, temperature);
      body.x += (fx / length) * move;
      body.y += (fy / length) * move;
    }
    temperature = Math.max(1, temperature * 0.985);
  }
  separate(bodies);
  const xs = bodies.map((body) => body.x);
  const ys = bodies.map((body) => body.y);
  if (Math.max(...ys) - Math.min(...ys) > Math.max(...xs) - Math.min(...xs)) {
    for (const body of bodies) [body.x, body.y] = [body.y, body.x];
    separate(bodies);
  }
  return bodies;
}

function groups(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]) {
  const parent = new Map(nodes.map((node) => [node.id, node.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  for (const edge of edges) {
    const a = find(edge.a);
    const b = find(edge.b);
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  const byRoot = new Map<string, { nodes: LayoutNode[]; edges: LayoutEdge[] }>();
  for (const node of [...nodes].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const root = find(node.id);
    const group = byRoot.get(root) ?? { nodes: [], edges: [] };
    group.nodes.push(node);
    byRoot.set(root, group);
  }
  for (const edge of edges) byRoot.get(find(edge.a))!.edges.push(edge);
  return [...byRoot.values()].sort(
    (a, b) => b.nodes.length - a.nodes.length || (a.nodes[0]!.id < b.nodes[0]!.id ? -1 : 1),
  );
}

function packGroups(laid: Body[][]): Body[] {
  const boxes = laid.map((bodies) => {
    const minX = Math.min(...bodies.map((body) => body.x - body.node.width / 2));
    const minY = Math.min(...bodies.map((body) => body.y - body.node.height / 2));
    const maxX = Math.max(...bodies.map((body) => body.x + body.node.width / 2));
    const maxY = Math.max(...bodies.map((body) => body.y + body.node.height / 2));
    return { bodies, minX, minY, width: maxX - minX, height: maxY - minY };
  });
  const rowWidth = Math.max(640, boxes[0]?.width ?? 0);
  const out: Body[] = [];
  let x = MARGIN;
  let y = MARGIN;
  let rowHeight = 0;
  for (const box of boxes) {
    if (x > MARGIN && x + box.width > MARGIN + rowWidth) {
      x = MARGIN;
      y += rowHeight + 48;
      rowHeight = 0;
    }
    for (const body of box.bodies) {
      body.x += x - box.minX;
      body.y += y - box.minY;
      out.push(body);
    }
    x += box.width + 64;
    rowHeight = Math.max(rowHeight, box.height);
  }
  return out;
}

function columns(nodes: readonly LayoutNode[], left: number, top: number, height: number): Body[] {
  const bodies: Body[] = [];
  let x = left;
  let y = top;
  let columnWidth = 0;
  for (const node of nodes) {
    if (y > top && y + node.height > top + height) {
      y = top;
      x += columnWidth + GAP * 2;
      columnWidth = 0;
    }
    bodies.push({ node, x: x + node.width / 2, y: y + node.height / 2 });
    y += node.height + ROW_GAP;
    columnWidth = Math.max(columnWidth, node.width);
  }
  return bodies;
}

function rows(nodes: readonly LayoutNode[], left: number, top: number, width: number): Body[] {
  const bodies: Body[] = [];
  let x = left;
  let y = top;
  let rowHeight = 0;
  for (const node of nodes) {
    if (x > left && x + node.width > left + width) {
      x = left;
      y += rowHeight + ROW_GAP;
      rowHeight = 0;
    }
    bodies.push({ node, x: x + node.width / 2, y: y + node.height / 2 });
    x += node.width + GAP;
    rowHeight = Math.max(rowHeight, node.height);
  }
  return bodies;
}

export function layoutNetwork(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): NetworkLayout {
  const kept = nodes.slice(0, LAYOUT_MAX);
  const ids = new Set(kept.map((node) => node.id));
  const lines = edges.filter((edge) => edge.a !== edge.b && ids.has(edge.a) && ids.has(edge.b));
  const key = layoutKey(kept, lines);
  const cached = cache.get(key);
  if (cached) return cached;

  const linked = new Set(lines.flatMap((edge) => [edge.a, edge.b]));
  const graph = packGroups(
    groups(
      kept.filter((node) => linked.has(node.id)),
      lines,
    ).map((group) => forceLayout(group.nodes, group.edges, hash(`${key}#${group.nodes[0]!.id}`))),
  );
  const hasGraph = graph.length > 0;
  const graphWidth = hasGraph ? Math.max(...graph.map((body) => body.x + body.node.width / 2)) - MARGIN : 0;
  const graphBottom = hasGraph ? Math.max(...graph.map((body) => body.y + body.node.height / 2)) : 0;
  const apart = kept.filter((node) => !linked.has(node.id));
  const graphHeight = graphBottom - MARGIN;
  const lonely =
    hasGraph && graphWidth / Math.max(1, graphHeight) < BOX_RATIO
      ? columns(apart, MARGIN + graphWidth + 48, MARGIN, Math.max(graphHeight, 200))
      : rows(apart, MARGIN, hasGraph ? graphBottom + 36 : MARGIN, Math.max(graphWidth, 640));
  const all = [...graph, ...lonely];
  const width = Math.max(...all.map((body) => body.x + body.node.width / 2), 0) + MARGIN;
  const height = Math.max(...all.map((body) => body.y + body.node.height / 2), 0) + MARGIN;
  const layout: NetworkLayout = {
    positions: new Map(all.map((body) => [body.node.id, { x: body.x, y: body.y }])),
    width,
    height,
  };
  cache.set(key, layout);
  return layout;
}

export function textWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) >= 0x2e80 ? fontSize : fontSize * 0.58;
  return Math.ceil(width);
}

export function __clearLayoutCacheForTest(): void {
  cache.clear();
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface Rect extends Point {
  readonly width: number;
  readonly height: number;
}

function overlaps(a: Rect, b: Rect, gap: number): boolean {
  return Math.abs(a.x - b.x) < (a.width + b.width) / 2 + gap && Math.abs(a.y - b.y) < (a.height + b.height) / 2 + gap;
}

const TEXT_SLACK = 1.05;

export function miniPointSize(title: string): { width: number; height: number } {
  return { width: Math.ceil(textWidth(title, 12) * TEXT_SLACK) + 24, height: 26 };
}

export function miniCentreSize(title: string): { width: number; height: number } {
  return { width: Math.ceil(textWidth(title, 14) * TEXT_SLACK) + 32, height: 36 };
}

export function noteWidth(text: string, fontSize: number, padX: number): number {
  return Math.ceil(textWidth(text, fontSize) * TEXT_SLACK) + padX * 2;
}

export interface MiniLabel extends LayoutNode {
  readonly parent?: string;
}

export interface MiniLayout {
  readonly centre: Point & { readonly width: number };
  readonly points: ReadonlyMap<string, Point & { readonly width: number }>;
}

const MINI_EDGE = 8;
const MINI_GAP = 6;
const MINI_CENTRE_GAP = 10;
const MINI_STEP = 2;
export const MINI_MIN_WIDTH = 92;
const MINI_SPREADS: ReadonlyArray<readonly [number, number]> = [
  [1, 1],
  [1.3, 1],
  [1, 1.3],
  [1.3, 1.3],
  [0.7, 1.3],
];

type Placed = Map<string, Rect>;

export function layoutMiniNetwork(
  box: { readonly width: number; readonly height: number },
  centreSize: { readonly width: number; readonly height: number },
  labels: readonly MiniLabel[],
): MiniLayout {
  const { width, height } = box;
  const centre: Rect = {
    x: width / 2,
    y: height / 2,
    width: Math.min(centreSize.width, width - MINI_EDGE * 2),
    height: centreSize.height,
  };
  const obstacles = (placed: Iterable<Rect>) => [
    [centre, MINI_CENTRE_GAP] as const,
    ...[...placed].map((rect) => [rect, MINI_GAP] as const),
  ];

  const spot = (w: number, h: number, want: Point, placed: Placed): (Point & { cost: number }) | null => {
    const minX = MINI_EDGE + w / 2;
    const maxX = width - MINI_EDGE - w / 2;
    if (minX > maxX) return null;
    const around = obstacles(placed.values());
    let best: (Point & { cost: number }) | null = null;
    for (let y = MINI_EDGE + h / 2; y <= height - MINI_EDGE - h / 2 + 1e-9; y += MINI_STEP) {
      const blocked: Array<readonly [number, number]> = [];
      for (const [other, gap] of around) {
        if (Math.abs(y - other.y) >= (h + other.height) / 2 + gap) continue;
        const reach = (w + other.width) / 2 + gap;
        blocked.push([other.x - reach, other.x + reach]);
      }
      for (const raw of [want.x, ...blocked.flat()]) {
        const x = Math.min(maxX, Math.max(minX, raw));
        if (blocked.some(([lo, hi]) => x > lo + 1e-9 && x < hi - 1e-9)) continue;
        const cost = (x - want.x) ** 2 + (y - want.y) ** 2;
        if (!best || cost < best.cost) best = { x, y, cost };
      }
    }
    return best;
  };

  const onEllipse = (set: readonly MiniLabel[], limit: number): Placed | null => {
    let best: { placed: Placed; moved: number } | null = null;
    for (const [sx, sy] of MINI_SPREADS) {
      const rx = Math.max(0, width / 2 - 72) * sx;
      const ry = Math.max(0, height / 2 - 34) * sy;
      const placed: Placed = new Map();
      let moved = 0;
      for (const [index, label] of set.entries()) {
        const angle = Math.PI * (-5 / 6) + (index / Math.max(1, set.length)) * Math.PI * 2;
        const want = { x: centre.x + Math.cos(angle) * rx, y: centre.y + Math.sin(angle) * ry };
        const w = Math.min(label.width, limit);
        const at = spot(w, label.height, want, placed);
        if (!at) break;
        moved += Math.sqrt(at.cost);
        placed.set(label.id, { x: at.x, y: at.y, width: w, height: label.height });
      }
      if (placed.size === set.length && (!best || moved < best.moved)) best = { placed, moved };
      if (best?.moved === 0) break;
    }
    return best?.placed ?? null;
  };

  const inRows = (set: readonly MiniLabel[], limit: number): Placed | null => {
    const h = Math.max(0, ...set.map((label) => label.height));
    const count = Math.floor((height - MINI_EDGE * 2 + MINI_GAP) / (h + MINI_GAP));
    if (count < 1) return set.length === 0 ? new Map() : null;
    const top = (height - (count * h + (count - 1) * MINI_GAP)) / 2 + h / 2;
    interface Segment {
      readonly y: number;
      readonly from: number;
      readonly to: number;
      readonly leftward: boolean;
    }
    const above: Segment[] = [];
    const right: Segment[] = [];
    const below: Segment[] = [];
    const left: Segment[] = [];
    for (let row = 0; row < count; row += 1) {
      const y = top + row * (h + MINI_GAP);
      if (Math.abs(y - centre.y) >= (h + centre.height) / 2 + MINI_CENTRE_GAP) {
        (y < centre.y ? above : below).push({
          y,
          from: MINI_EDGE,
          to: width - MINI_EDGE,
          leftward: y > centre.y,
        });
      } else {
        left.push({ y, from: MINI_EDGE, to: centre.x - centre.width / 2 - MINI_CENTRE_GAP, leftward: false });
        right.push({ y, from: centre.x + centre.width / 2 + MINI_CENTRE_GAP, to: width - MINI_EDGE, leftward: false });
      }
    }
    const segments = [...above, ...right, ...below.reverse(), ...left.reverse()];
    const widths = set.map((label) => Math.min(label.width, limit));
    for (let most = 1; most <= set.length; most += 1) {
      const taken: number[][] = segments.map(() => []);
      let next = 0;
      for (const [index, segment] of segments.entries()) {
        let used = 0;
        while (next < set.length && taken[index]!.length < most) {
          const add = widths[next]! + (taken[index]!.length > 0 ? MINI_GAP : 0);
          if (used + add > segment.to - segment.from + 1e-9) break;
          used += add;
          taken[index]!.push(next);
          next += 1;
        }
      }
      if (next < set.length) continue;
      const placed: Placed = new Map();
      for (const [index, segment] of segments.entries()) {
        const members = segment.leftward ? [...taken[index]!].reverse() : taken[index]!;
        const sum = members.reduce((total, member) => total + widths[member]!, 0);
        const space = (segment.to - segment.from - sum) / (members.length + 1);
        let x = segment.from;
        for (const member of members) {
          x += space;
          const label = set[member]!;
          placed.set(label.id, {
            x: x + widths[member]! / 2,
            y: segment.y,
            width: widths[member]!,
            height: label.height,
          });
          x += widths[member]!;
        }
      }
      return placed;
    }
    return null;
  };

  const fits = (set: readonly MiniLabel[], limit: number) => onEllipse(set, limit) ?? inRows(set, limit);

  const floor = Math.min(MINI_MIN_WIDTH, width - MINI_EDGE * 2);
  let kept = [...labels];
  const dropOrder = [
    ...labels.filter((label) => label.parent).reverse(),
    ...labels.filter((label) => !label.parent).reverse(),
  ];
  let placed = fits(kept, floor);
  for (const victim of dropOrder) {
    if (placed) break;
    if (!kept.includes(victim)) continue;
    kept = kept.filter((label) => label !== victim && label.parent !== victim.id);
    placed = fits(kept, floor);
  }
  let low = floor;
  let high = Math.max(floor, Math.min(width - MINI_EDGE * 2, Math.max(0, ...kept.map((label) => label.width))));
  const whole = high > low ? fits(kept, high) : null;
  if (whole) placed = whole;
  else {
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      const tried = fits(kept, middle);
      if (tried) {
        low = middle;
        placed = tried;
      } else high = middle;
    }
  }
  return {
    centre: { x: centre.x, y: centre.y, width: centre.width },
    points: new Map(
      [...(placed ?? new Map<string, Rect>())].map(([id, rect]) => [id, { x: rect.x, y: rect.y, width: rect.width }]),
    ),
  };
}

export interface NoteBox {
  readonly id: string;
  readonly a: Point;
  readonly b: Point;
  readonly width: number;
  readonly height: number;
}

const NOTE_GAP = 4;
const NOTE_ALONG = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74];

export function placeNotes(notes: readonly NoteBox[], points: readonly Rect[]): Map<string, Point> {
  const placed: Rect[] = [];
  const out = new Map<string, Point>();
  for (const note of notes) {
    const dx = note.b.x - note.a.x;
    const dy = note.b.y - note.a.y;
    const length = Math.max(1, Math.hypot(dx, dy));
    const step = note.height + NOTE_GAP;
    const candidates: Point[] = [];
    for (const shift of [0, 1, -1, 2, -2]) {
      for (const t of NOTE_ALONG) {
        candidates.push({
          x: note.a.x + dx * t + (-dy / length) * shift * step,
          y: note.a.y + dy * t + (dx / length) * shift * step,
        });
      }
    }
    const box = (at: Point): Rect => ({ ...at, width: note.width, height: note.height });
    const clearOfPoints = candidates.filter((at) => !points.some((point) => overlaps(box(at), point, NOTE_GAP)));
    const chosen =
      clearOfPoints.find((at) => !placed.some((other) => overlaps(box(at), other, 0))) ??
      clearOfPoints[0] ??
      candidates[0]!;
    placed.push(box(chosen));
    out.set(note.id, chosen);
  }
  return out;
}
