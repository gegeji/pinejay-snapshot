export const WIDTH = 48;
export const HEIGHT = 44;
export const MARGIN = 1;

type Matrix = [number, number, number, number];
export type Box = { minX: number; minY: number; maxX: number; maxY: number };

function parseTransform(value: string | undefined, m: Matrix): Matrix {
  let [sx, sy, tx, ty] = m;
  for (const [, op, args] of (value ?? '').matchAll(/(translate|scale)\(([^)]*)\)/g)) {
    const n = args
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (op === 'translate') {
      tx += sx * n[0];
      ty += sy * (n[1] ?? 0);
    } else {
      sx *= n[0];
      sy *= n[1] ?? n[0];
    }
  }
  return [sx, sy, tx, ty];
}

function pathPoints(d: string): Array<[number, number]> {
  const tokens = d.match(/[MLHVCAZ]|-?\d*\.?\d+(?:e-?\d+)?/gi) ?? [];
  const points: Array<[number, number]> = [];
  let i = 0;
  let cmd = '';
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[A-Z]/i.test(tokens[i])) cmd = tokens[i++];
    if (/[a-z]/.test(cmd)) throw new Error(`relative path command ${cmd} is not supported`);
    if (cmd === 'M' || cmd === 'L') {
      x = num();
      y = num();
      if (cmd === 'M') [startX, startY] = [x, y];
      points.push([x, y]);
    } else if (cmd === 'H') {
      x = num();
      points.push([x, y]);
    } else if (cmd === 'V') {
      y = num();
      points.push([x, y]);
    } else if (cmd === 'C') {
      const [x1, y1, x2, y2, x3, y3] = [num(), num(), num(), num(), num(), num()];
      for (let t = 0; t <= 1; t += 1 / 32) {
        const u = 1 - t;
        points.push([
          u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
          u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
        ]);
      }
      [x, y] = [x3, y3];
    } else if (cmd === 'A') {
      const [rx, ry, , large, sweep, x2, y2] = [num(), num(), num(), num(), num(), num(), num()];
      points.push(...arcPoints(x, y, rx, ry, large === 1, sweep === 1, x2, y2));
      [x, y] = [x2, y2];
    } else if (cmd === 'Z') {
      [x, y] = [startX, startY];
    } else {
      throw new Error(`unsupported path command ${cmd}`);
    }
  }
  return points;
}

function arcPoints(
  x1: number,
  y1: number,
  rx: number,
  ry: number,
  large: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
) {
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const scale = Math.max(1, Math.sqrt((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry)));
  rx *= scale;
  ry *= scale;
  const num = rx * rx * ry * ry - rx * rx * dy * dy - ry * ry * dx * dx;
  const den = rx * rx * dy * dy + ry * ry * dx * dx;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx = (k * rx * dy) / ry + (x1 + x2) / 2;
  const cy = (-k * ry * dx) / rx + (y1 + y2) / 2;
  const a1 = Math.atan2((y1 - cy) / ry, (x1 - cx) / rx);
  let delta = Math.atan2((y2 - cy) / ry, (x2 - cx) / rx) - a1;
  if (sweep && delta < 0) delta += 2 * Math.PI;
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  const points: Array<[number, number]> = [];
  for (let s = 0; s <= 64; s++) {
    const a = a1 + (delta * s) / 64;
    points.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return points;
}

export function inkBox(svg: string): Box {
  const box: Box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const stack: Matrix[] = [[1, 1, 0, 0]];
  let inClip = false;
  for (const [, closing, tag, attrs] of svg.matchAll(/<(\/?)(\w+)([^>]*?)\/?>/g)) {
    if (tag === 'svg' || tag === 'title') continue;
    if (tag === 'defs' || tag === 'clipPath') {
      inClip = tag === 'clipPath' ? !closing : inClip;
      continue;
    }
    if (inClip || (tag === 'rect' && /clip-path=/.test(attrs))) continue;
    if (tag === 'g') {
      if (closing) stack.pop();
      else stack.push(parseTransform(/transform="([^"]*)"/.exec(attrs)?.[1], stack[stack.length - 1]));
      continue;
    }
    if (closing) continue;
    const attr = (name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1];
    const m = stack[stack.length - 1];
    const stroke = attr('stroke');
    const half = stroke && stroke !== 'none' ? Number(attr('stroke-width') ?? 1) / 2 : 0;
    let points: Array<[number, number]>;
    const pad = half;
    if (tag === 'circle') {
      const [cx, cy, r] = ['cx', 'cy', 'r'].map((n) => Number(attr(n)));
      points = [
        [cx - r, cy - r],
        [cx + r, cy + r],
      ];
    } else if (tag === 'path') {
      points = pathPoints(attr('d') ?? '');
    } else {
      throw new Error(`unsupported element <${tag}>`);
    }
    for (const [px, py] of points) {
      const x = m[0] * px + m[2];
      const y = m[1] * py + m[3];
      const padX = pad * Math.abs(m[0]);
      const padY = pad * Math.abs(m[1]);
      box.minX = Math.min(box.minX, x - padX);
      box.maxX = Math.max(box.maxX, x + padX);
      box.minY = Math.min(box.minY, y - padY);
      box.maxY = Math.max(box.maxY, y + padY);
    }
  }
  return box;
}
