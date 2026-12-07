export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PreviewPlacementInput {
  anchorX: number;
  anchorTop: number;
  anchorBottom: number;
  width: number;
  height: number;
  bounds: Rect;
  prefer?: 'below' | 'above';
  gap?: number;
  margin?: number;
  avoid?: readonly Rect[];
}

export interface PreviewPlacement {
  left: number;
  top: number;
  side: 'below' | 'above';
  clear: boolean;
}

const touches = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

export function placePreview(input: PreviewPlacementInput): PreviewPlacement {
  const { anchorX, anchorTop, anchorBottom, width, height, bounds, prefer = 'below', gap = 10, margin = 8 } = input;
  const avoid = input.avoid ?? [];
  const pointBox: Rect = { left: anchorX - 8, right: anchorX + 8, top: anchorTop, bottom: anchorBottom };
  const obstacles = [...avoid, pointBox];
  const minLeft = bounds.left + margin;
  const maxLeft = Math.max(minLeft, bounds.right - width - margin);
  const clamp = (x: number) => Math.max(minLeft, Math.min(x, maxLeft));
  const below = anchorBottom + gap;
  const above = anchorTop - gap - height;
  const home = { left: clamp(anchorX - width / 2), top: prefer === 'below' ? below : above };

  const tops = new Set<number>([below, above]);
  for (const item of avoid) {
    tops.add(item.bottom + gap);
    tops.add(item.top - gap - height);
  }
  const lefts = new Set<number>([home.left]);
  for (const item of avoid) {
    lefts.add(clamp(item.left - width - gap));
    lefts.add(clamp(item.right + gap));
  }

  let best: { left: number; top: number; cost: number } | null = null;
  for (const top of tops) {
    if (top < bounds.top + margin || top + height > bounds.bottom - margin) continue;
    for (const left of lefts) {
      const box: Rect = { left, top, right: left + width, bottom: top + height };
      if (obstacles.some((item) => touches(box, item))) continue;
      const cost = Math.abs(left - home.left) + Math.abs(top - home.top) * 1.5 + (top === home.top ? 0 : 1);
      if (!best || cost < best.cost) best = { left, top, cost };
    }
  }
  if (!best) return { left: home.left, top: home.top, side: prefer, clear: false };
  return { left: best.left, top: best.top, side: best.top >= anchorBottom ? 'below' : 'above', clear: true };
}
