import { describe, expect, it } from 'vitest';

import { centredView } from './mapView';

const base = { k: 1, width: 1400, height: 600, insetRight: 596, insetBottom: 0, narrow: false };

describe('centredView', () => {
  it('puts a detour high above the path in the middle of the uncovered area, on screen', () => {
    const at = { x: 900, y: 20 };
    const view = centredView({ ...base, at });
    expect(view.x + at.x).toBeCloseTo((1400 - 596) / 2);
    expect(view.y + at.y).toBeCloseTo(300);
  });

  it('keeps a main-path point where it was, on the axis', () => {
    const view = centredView({ ...base, at: { x: 500, y: 260 } });
    expect(view.y + 260).toBeCloseTo(300);
  });

  it('centres down the part above the sheet on narrow', () => {
    const view = centredView({
      ...base,
      narrow: true,
      width: 390,
      height: 844,
      insetRight: 0,
      insetBottom: 230,
      at: { x: 150, y: 1000 },
    });
    expect(view.x).toBe(0);
    expect(view.y + 1000).toBeCloseTo((844 - 230) / 2);
  });

  it('scales with the zoom', () => {
    const view = centredView({ ...base, k: 2, at: { x: 100, y: 50 } });
    expect(view.x + 200).toBeCloseTo(402);
    expect(view.y + 100).toBeCloseTo(300);
  });
});
