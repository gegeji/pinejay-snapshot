import { createHash } from 'node:crypto';

import { WIDGET_STYLE_SETS } from './sets/index.js';
import type { StyleSet, StyleSetColor, StyleSetId, StyleSetVariantOption } from './types.js';

export const STYLE_CATEGORIES = [
  'quantity-comparison',
  'function-relation',
  'process-structure',
  'definition-conclusion',
  'ranking-grouping',
  'icon-count',
  'humanities-narrative',
  'artwork-plate',
] as const;
export type StyleCategory = (typeof STYLE_CATEGORIES)[number];

export const STYLE_CATEGORY_LABELS: Record<StyleCategory, string> = {
  'quantity-comparison': '数量对照',
  'function-relation': '函数关系',
  'process-structure': '流程结构',
  'definition-conclusion': '定义与结论',
  'ranking-grouping': '排行与分组',
  'icon-count': '图标计数',
  'humanities-narrative': '人文叙述',
  'artwork-plate': '作品图版',
};

export const CATEGORY_STYLE_SETS: Record<StyleCategory, readonly StyleSetId[]> = {
  'quantity-comparison': ['economist', 'nikkei', 'ft'],
  'function-relation': ['journal'],
  'process-structure': ['blueprint', 'journal'],
  'definition-conclusion': ['swiss'],
  'ranking-grouping': ['thepaper'],
  'icon-count': ['isotype'],
  'humanities-narrative': ['twreporter'],
  'artwork-plate': ['artwork'],
};

export const RECENT_SETS_AVOIDED = 2;
export const STYLE_HISTORY_WINDOW = 8;
export const WARM_PAPER_LIMIT = 1;

const SETS_BY_ID = new Map<StyleSetId, StyleSet>(WIDGET_STYLE_SETS.map((set) => [set.id, set]));

export function isStyleCategory(value: unknown): value is StyleCategory {
  return typeof value === 'string' && (STYLE_CATEGORIES as readonly string[]).includes(value);
}

export function findStyleSet(id: string): StyleSet | undefined {
  return SETS_BY_ID.get(id as StyleSetId);
}

export function styleSet(id: StyleSetId): StyleSet {
  const set = SETS_BY_ID.get(id);
  if (!set) throw new Error(`unknown style set ${id}`);
  return set;
}

export function styleSetLabel(set: Pick<StyleSet, 'number' | 'name'>): string {
  return `${set.number} ${set.name}`;
}

export function findVariant(set: StyleSet, variantId: string | null): StyleSetVariantOption | null {
  if (!variantId) return null;
  return set.variable?.options?.find((option) => option.id === variantId) ?? null;
}

export function effectiveColors(set: StyleSet, variantId: string | null): StyleSetColor[] {
  const variant = findVariant(set, variantId);
  const colors = [...set.colors];
  for (const replacement of variant?.colors ?? []) {
    const index = colors.findIndex((color) =>
      replacement.role ? color.role === replacement.role : color.role === null && color.name === replacement.name,
    );
    if (index >= 0) colors[index] = replacement;
    else colors.push(replacement);
  }
  return colors;
}

export interface StyleChoice {
  styleSetId: StyleSetId;
  variantId: string | null;
  category: StyleCategory;
}

function seededUniform(seed: string): number {
  return createHash('sha256').update(seed).digest().readUInt32BE(0) / 0x1_0000_0000;
}

function pick<T>(items: readonly T[], weights: readonly number[], seed: string): T {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let draw = seededUniform(seed) * total;
  for (let i = 0; i < items.length; i++) {
    draw -= weights[i]!;
    if (draw < 0) return items[i]!;
  }
  return items[items.length - 1]!;
}

export class StyleDrawError extends Error {}

export function drawStyle(input: {
  category: StyleCategory;
  recent: readonly StyleChoice[];
  seed: string;
  exclude?: readonly StyleSetId[];
}): StyleChoice {
  if (input.category === 'artwork-plate') {
    return { styleSetId: 'artwork', variantId: null, category: input.category };
  }
  const exclude = new Set(input.exclude ?? []);
  const suited = CATEGORY_STYLE_SETS[input.category].filter((id) => !exclude.has(id));
  if (suited.length === 0) throw new StyleDrawError('no other style set suits this category');
  const recentSets: StyleSetId[] = [];
  for (const choice of input.recent) {
    if (!recentSets.includes(choice.styleSetId)) recentSets.push(choice.styleSetId);
    if (recentSets.length === RECENT_SETS_AVOIDED) break;
  }
  let candidates = suited.filter((id) => !recentSets.includes(id));
  if (candidates.length === 0) candidates = suited.filter((id) => id !== recentSets[0]);
  if (candidates.length === 0) candidates = suited;
  const styleSetId = pick(
    candidates,
    candidates.map(() => 1),
    `${input.seed}:set`,
  );
  return {
    styleSetId,
    variantId: drawVariant(styleSet(styleSetId), input.recent, input.seed),
    category: input.category,
  };
}

function drawVariant(set: StyleSet, recent: readonly StyleChoice[], seed: string): string | null {
  const options = set.variable?.options;
  if (!options || options.length === 0 || set.id === 'artwork') return null;
  const window = recent.slice(0, STYLE_HISTORY_WINDOW);
  const warmUses = window.filter((choice) => {
    const chosen = findStyleSet(choice.styleSetId);
    return !!chosen && !!findVariant(chosen, choice.variantId)?.warmPaper;
  }).length;
  const eligible = options.filter((option) => !option.warmPaper || warmUses < WARM_PAPER_LIMIT);
  const pool = eligible.length > 0 ? eligible : options.filter((option) => !option.warmPaper);
  const uses = (option: StyleSetVariantOption) =>
    window.filter((choice) => choice.styleSetId === set.id && choice.variantId === option.id).length;
  return pick(
    pool,
    pool.map((option) => 1 / (1 + uses(option))),
    `${seed}:variant`,
  ).id;
}
