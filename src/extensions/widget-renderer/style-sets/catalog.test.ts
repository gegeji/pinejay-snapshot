import { describe, expect, test } from 'vitest';

import {
  CATEGORY_STYLE_SETS,
  drawStyle,
  effectiveColors,
  STYLE_CATEGORIES,
  STYLE_HISTORY_WINDOW,
  StyleDrawError,
  styleSet,
  type StyleCategory,
  type StyleChoice,
} from './catalog.js';
import type { StyleSetId } from './types.js';

const SEEDS = Array.from({ length: 300 }, (_, index) => `toolu_seed_${index}`);

function used(
  styleSetId: StyleSetId,
  variantId: string | null = null,
  category: StyleCategory = 'quantity-comparison',
) {
  return { styleSetId, variantId, category } satisfies StyleChoice;
}

function drawAll(category: StyleCategory, recent: StyleChoice[] = [], exclude?: StyleSetId[]) {
  return SEEDS.map((seed) => drawStyle({ category, recent, seed, exclude }));
}

describe('drawing a whole style set', () => {
  test('every category draws only from its own suited sets, and over many seeds reaches each of them', () => {
    for (const category of STYLE_CATEGORIES.filter((entry) => entry !== 'artwork-plate')) {
      const drawn = new Set(drawAll(category).map((choice) => choice.styleSetId));
      expect([...drawn].sort(), category).toEqual([...CATEGORY_STYLE_SETS[category]].sort());
    }
    expect(drawAll('quantity-comparison').every((choice) => choice.category === 'quantity-comparison')).toBe(true);
  });

  test('the sets of the last two published widgets are avoided', () => {
    const recent = [used('economist'), used('nikkei'), used('ft', 'white')];
    expect(new Set(drawAll('quantity-comparison', recent).map((choice) => choice.styleSetId))).toEqual(new Set(['ft']));
    const repeated = [used('economist'), used('economist'), used('nikkei')];
    expect(new Set(drawAll('quantity-comparison', repeated).map((choice) => choice.styleSetId))).toEqual(
      new Set(['ft']),
    );
  });

  test('when avoiding two leaves nothing, only the last set is avoided', () => {
    const recent = [used('blueprint', null, 'process-structure'), used('journal', null, 'process-structure')];
    expect(new Set(drawAll('process-structure', recent).map((choice) => choice.styleSetId))).toEqual(
      new Set(['journal']),
    );
  });

  test('a category with a single set always gets it, even right after using it', () => {
    const recent = [used('journal', 'two-stacked', 'function-relation'), used('journal', null, 'function-relation')];
    expect(new Set(drawAll('function-relation', recent).map((choice) => choice.styleSetId))).toEqual(
      new Set(['journal']),
    );
    expect(new Set(drawAll('icon-count').map((choice) => choice.styleSetId))).toEqual(new Set(['isotype']));
  });

  test('warm paper is drawn at most once in the recent window', () => {
    const others = [used('economist'), used('nikkei')];
    const filler = Array.from({ length: STYLE_HISTORY_WINDOW - 3 }, () => used('swiss', null, 'definition-conclusion'));
    const withinWindow = [...others, ...filler, used('ft', 'pink')];
    expect(withinWindow).toHaveLength(STYLE_HISTORY_WINDOW);
    const drawn = drawAll('quantity-comparison', withinWindow);
    expect(drawn.every((choice) => choice.styleSetId === 'ft')).toBe(true);
    expect(new Set(drawn.map((choice) => choice.variantId))).toEqual(new Set(['white']));

    const outsideWindow = [...others, ...filler, used('swiss', null, 'definition-conclusion'), used('ft', 'pink')];
    expect(new Set(drawAll('quantity-comparison', outsideWindow).map((choice) => choice.variantId))).toEqual(
      new Set(['pink', 'white']),
    );
  });

  test('the same seed gives the same draw, and a variant used often in the window is drawn less', () => {
    const recent = Array.from({ length: STYLE_HISTORY_WINDOW - 1 }, () =>
      used('journal', 'two-side-by-side', 'function-relation'),
    );
    const first = drawAll('function-relation', recent);
    expect(drawAll('function-relation', recent)).toEqual(first);
    const counts = new Map<string | null, number>();
    for (const choice of first) counts.set(choice.variantId, (counts.get(choice.variantId) ?? 0) + 1);
    expect(counts.get('two-side-by-side') ?? 0).toBeLessThan(SEEDS.length * 0.1);
    for (const variant of ['two-stacked', 'three-in-row', 'two-by-two']) {
      expect(counts.get(variant) ?? 0, variant).toBeGreaterThan(SEEDS.length * 0.2);
    }
  });

  test('a set without options draws no variant', () => {
    expect(
      drawAll('process-structure')
        .filter((choice) => choice.styleSetId === 'blueprint')
        .every((choice) => choice.variantId === null),
    ).toBe(true);
  });

  test('an artwork plate always gets the artwork set, which is never drawn for other content', () => {
    const recent = [used('artwork', 'single-numbered', 'artwork-plate'), used('artwork', null, 'artwork-plate')];
    for (const choice of drawAll('artwork-plate', recent)) {
      expect(choice).toEqual({ styleSetId: 'artwork', variantId: null, category: 'artwork-plate' });
    }
    expect(styleSet('artwork').drawn).toBe(false);
    for (const [category, sets] of Object.entries(CATEGORY_STYLE_SETS)) {
      if (category !== 'artwork-plate') expect(sets).not.toContain('artwork');
    }
  });

  test('a redraw leaves out the set it replaces, and fails when no other set suits the category', () => {
    const drawn = drawAll('quantity-comparison', [], ['economist']);
    expect(new Set(drawn.map((choice) => choice.styleSetId))).toEqual(new Set(['nikkei', 'ft']));
    const recent = [used('nikkei'), used('ft', 'white')];
    expect(new Set(drawAll('quantity-comparison', recent, ['economist']).map((choice) => choice.styleSetId))).toEqual(
      new Set(['ft']),
    );
    expect(() =>
      drawStyle({ category: 'function-relation', recent: [], seed: 'toolu_x', exclude: ['journal'] }),
    ).toThrow(StyleDrawError);
  });
});

describe('a variant applied to the set colors', () => {
  test('a variant color replaces the base color with its role, and adds colors the base lacks', () => {
    const ft = styleSet('ft');
    const pink = effectiveColors(ft, 'pink');
    const white = effectiveColors(ft, 'white');
    const paper = (colors: typeof pink) => colors.filter((color) => color.role === 'paper');
    expect(paper(pink)).toHaveLength(1);
    expect(paper(white)).toHaveLength(1);
    expect(paper(pink)[0]!.hex).not.toBe(paper(white)[0]!.hex);
    expect(effectiveColors(ft, null)).toEqual(ft.colors);
  });
});
