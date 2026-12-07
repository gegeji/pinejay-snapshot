import { describe, it, expect } from 'vitest';

import {
  clampPan,
  clampScale,
  fitScale,
  fitTransform,
  MAX_SCALE,
  MIN_SCALE,
  parseSvgSize,
  wheelZoomFactor,
  zoomAt,
  zoomTo,
} from './diagramViewport';

const COLUMN = { width: 745, height: 400 };
const WIDE = { width: 2416, height: 908.5 };

describe('parseSvgSize', () => {
  it('reads the intrinsic size from the viewBox, not the 100% width attribute', () => {
    const svg = '<svg id="x" width="100%" viewBox="-50 -10 2416 908.5" style="max-width: 2416px;">';
    expect(parseSvgSize(svg)).toEqual({ width: 2416, height: 908.5 });
  });

  it('returns null when there is no usable viewBox', () => {
    expect(parseSvgSize('<svg width="100%">')).toBeNull();
    expect(parseSvgSize('<svg viewBox="0 0 0 0">')).toBeNull();
  });
});

describe('fitScale', () => {
  it('shrinks a drawing wider than its viewport', () => {
    expect(fitScale(WIDE, COLUMN)).toBeCloseTo(745 / 2416, 5);
  });

  it('never magnifies a small drawing to fill the box', () => {
    expect(fitScale({ width: 200, height: 100 }, COLUMN)).toBe(1);
  });

  it('falls back to 1 before the viewport has been measured', () => {
    expect(fitScale(WIDE, { width: 0, height: 0 })).toBe(1);
  });
});

describe('clampScale', () => {
  it('holds the zoom inside its bounds', () => {
    expect(clampScale(0.001)).toBe(MIN_SCALE);
    expect(clampScale(99)).toBe(MAX_SCALE);
    expect(clampScale(Number.NaN)).toBe(1);
  });
});

describe('clampPan', () => {
  it('centres a drawing smaller than the viewport instead of letting it drift', () => {
    const panned = clampPan({ scale: 1, x: -400, y: -400 }, { width: 200, height: 100 }, COLUMN);
    expect(panned.x).toBeCloseTo((745 - 200) / 2, 5);
    expect(panned.y).toBeCloseTo((400 - 100) / 2, 5);
  });

  it('stops an oversized drawing at its own edges', () => {
    const content = { width: 2416, height: 900 };
    expect(clampPan({ scale: 1, x: 300, y: 0 }, content, COLUMN).x).toBe(0);
    expect(clampPan({ scale: 1, x: -9999, y: 0 }, content, COLUMN).x).toBe(745 - 2416);
  });
});

describe('zoomAt', () => {
  it('holds the point under the cursor still', () => {
    const start = fitTransform(WIDE, COLUMN);
    const focus = { x: 500, y: 200 };
    const before = { x: (focus.x - start.x) / start.scale, y: (focus.y - start.y) / start.scale };
    const zoomed = zoomAt(start, 2, focus, WIDE, COLUMN);
    const after = { x: (focus.x - zoomed.x) / zoomed.scale, y: (focus.y - zoomed.y) / zoomed.scale };
    expect(zoomed.scale).toBeCloseTo(start.scale * 2, 5);
    expect(after.x).toBeCloseTo(before.x, 3);
    expect(after.y).toBeCloseTo(before.y, 3);
  });

  it('keeps the focus point honest when the zoom is clamped', () => {
    const start = { scale: MAX_SCALE, x: 0, y: 0 };
    const zoomed = zoomAt(start, 4, { x: 100, y: 100 }, WIDE, COLUMN);
    expect(zoomed.scale).toBe(MAX_SCALE);
    expect(zoomed.x).toBe(0);
  });

  it('re-centres rather than stranding the drawing when zooming out past the viewport', () => {
    const zoomed = zoomAt({ scale: 2, x: -1000, y: -500 }, 0.1, { x: 10, y: 10 }, WIDE, COLUMN);
    expect(zoomed.scale).toBe(MIN_SCALE);
    expect(zoomed.x).toBeCloseTo((COLUMN.width - WIDE.width * MIN_SCALE) / 2, 5);
  });

  it('keeps a still-oversized drawing within its own edges after zooming out', () => {
    const zoomed = zoomAt({ scale: 4, x: -3000, y: -1200 }, 0.5, { x: 300, y: 150 }, WIDE, COLUMN);
    expect(zoomed.x).toBeLessThanOrEqual(0);
    expect(zoomed.x).toBeGreaterThanOrEqual(COLUMN.width - WIDE.width * zoomed.scale);
  });
});

describe('zoomTo', () => {
  it('reaches the requested scale about the viewport centre', () => {
    const start = fitTransform(WIDE, COLUMN);
    expect(zoomTo(start, 1, WIDE, COLUMN).scale).toBe(1);
  });
});

describe('wheelZoomFactor', () => {
  it('magnifies on scroll up and shrinks on scroll down', () => {
    expect(wheelZoomFactor(-100)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100)).toBeLessThan(1);
    expect(wheelZoomFactor(0)).toBe(1);
  });
});
