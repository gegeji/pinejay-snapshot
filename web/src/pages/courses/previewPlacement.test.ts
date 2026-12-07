import { describe, expect, it } from 'vitest';

import { placePreview, type Rect } from './previewPlacement';

const bounds = { left: 0, right: 1000, top: 0, bottom: 600 };
const base = { anchorX: 500, anchorTop: 200, anchorBottom: 210, width: 236, height: 104, bounds };
const touches = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const boxOf = (placed: { left: number; top: number }, width = 236, height = 104): Rect => ({
  left: placed.left,
  top: placed.top,
  right: placed.left + width,
  bottom: placed.top + height,
});

describe('placePreview', () => {
  it('hangs below the point by default, centred on it', () => {
    expect(placePreview(base)).toEqual({ left: 382, top: 220, side: 'below', clear: true });
  });

  it('flips above when the room below is short', () => {
    const placed = placePreview({ ...base, anchorTop: 540, anchorBottom: 550 });
    expect(placed.side).toBe('above');
    expect(placed.top).toBe(540 - 10 - 104);
  });

  it('clamps horizontally inside the bounds', () => {
    expect(placePreview({ ...base, anchorX: 5 }).left).toBe(8);
    expect(placePreview({ ...base, anchorX: 999 }).left).toBe(1000 - 236 - 8);
  });

  it('keeps clear of an area the bounds already exclude', () => {
    expect(placePreview({ ...base, anchorX: 900, bounds: { ...bounds, right: 420 } }).left).toBe(420 - 236 - 8);
  });

  describe('with the geometry of a course map', () => {
    const area = { left: 0, right: 780, top: 0, bottom: 900 };
    const titles: Rect[] = [
      { left: 12, top: 324, right: 200, bottom: 342 },
      { left: 420, top: 324, right: 520, bottom: 342 },
      { left: 516, top: 324, right: 616, bottom: 342 },
    ];
    const label: Rect = { left: 346, top: 468, right: 434, bottom: 486 };
    const avoid = [...titles, label];
    const common = { width: 236, height: 104, bounds: area, avoid };

    it('stays within 60 px of a point near the current lesson, over no title or label', () => {
      for (const x of [236, 280, 324, 368, 390, 412]) {
        const placed = placePreview({ ...common, anchorX: x, anchorTop: 444, anchorBottom: 456 });
        expect(placed.clear).toBe(true);
        for (const item of avoid) expect(touches(boxOf(placed), item)).toBe(false);
        const box = boxOf(placed);
        const distance = box.top >= 456 ? box.top - 456 : 444 - box.bottom;
        expect(distance).toBeLessThanOrEqual(60);
        expect(placed.left).toBeGreaterThanOrEqual(0);
        expect(placed.left + 236).toBeLessThanOrEqual(780);
      }
    });

    it('stays directly below an ordinary point', () => {
      const placed = placePreview({ ...common, anchorX: 100, anchorTop: 444, anchorBottom: 456 });
      expect(placed).toMatchObject({ top: 466, side: 'below', clear: true });
    });

    it('does not cover the point it belongs to', () => {
      const placed = placePreview({ ...common, anchorX: 368, anchorTop: 444, anchorBottom: 456 });
      expect(touches(boxOf(placed), { left: 360, top: 444, right: 376, bottom: 456 })).toBe(false);
    });

    it('says so, and does not pick a covering position, when nothing is clear', () => {
      const wall: Rect = { left: 0, top: 0, right: 780, bottom: 900 };
      expect(placePreview({ ...common, anchorX: 300, anchorTop: 444, anchorBottom: 456, avoid: [wall] }).clear).toBe(
        false,
      );
    });
  });
});
