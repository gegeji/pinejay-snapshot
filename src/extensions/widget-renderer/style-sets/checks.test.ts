import { describe, expect, test } from 'vitest';

import { findFixedPaperViolation, findWidgetThemeViolation } from '../theme-validation.js';
import { findWidgetVisualContractViolation } from '../visual-contract-validation.js';
import { styledTestHtml } from '../test-helpers.js';
import { styleSet, type StyleChoice } from './catalog.js';
import {
  describeFailedChecks,
  findStyleColorViolation,
  MAX_ISOTYPE_ICON_KINDS,
  runStyleChecks,
  STYLE_CHECK_KEYS,
  WIDGET_FRAME_WIDTH,
  type StyleCaptureSize,
  type StyleCheckKey,
} from './checks.js';
import { ISOTYPE_ICONS } from './isotype-icons.js';
import { variantSample } from './present.js';
import { WIDGET_STYLE_SETS } from './sets/index.js';

const JOURNAL: StyleChoice = { styleSetId: 'journal', variantId: null, category: 'function-relation' };
const ISOTYPE: StyleChoice = { styleSetId: 'isotype', variantId: null, category: 'icon-count' };
const ARTWORK: StyleChoice = { styleSetId: 'artwork', variantId: 'single-numbered', category: 'artwork-plate' };

function check(choice: StyleChoice, html: string, key: StyleCheckKey, capture?: StyleCaptureSize) {
  return runStyleChecks(choice, html, capture).find((result) => result.key === key)!;
}

function failed(choice: StyleChoice, html: string, capture?: StyleCaptureSize): StyleCheckKey[] {
  return runStyleChecks(choice, html, capture)
    .filter((result) => !result.passed)
    .map((result) => result.key);
}

const journal = (body = '<p>收益率随买入价下降。</p>') => styledTestHtml(body);
const icon = (name: string) => `<svg width="32" height="32"><use href="#iso-${name}"/></svg>`;

describe('the Host checks of a style-set widget', () => {
  test('a widget in the set passes all eight checks, in their fixed order', () => {
    const results = runStyleChecks(JOURNAL, journal());
    expect(results.map((result) => result.key)).toEqual([...STYLE_CHECK_KEYS]);
    expect(results.filter((result) => !result.passed)).toEqual([]);
    expect(results.every((result) => result.detail.length > 0)).toBe(true);
  });

  test('palette: a role the spec does not list fails, and so do more hues than the set allows', () => {
    const extraRole = journal().replace(':root {', ':root { --w-series-4: #0072B2;');
    expect(check(JOURNAL, extraRole, 'palette')).toMatchObject({ passed: false });
    expect(check(JOURNAL, extraRole, 'palette').detail).toContain('--w-series-4');

    const threeHues = journal(
      '<p style="color: var(--w-accent)">橙</p><p style="color: var(--w-series-1)">蓝</p><p style="border-top: 1px solid #009E73">绿</p>',
    );
    const result = check(JOURNAL, threeHues, 'palette');
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('3 种有彩色');
    expect(result.detail).toContain('至多 2 种');
    const twoHues = journal('<p style="color: var(--w-accent)">橙</p><p style="color: var(--w-series-1)">蓝</p>');
    expect(check(JOURNAL, twoHues, 'palette')).toMatchObject({ passed: true });
  });

  test('contrast: a palette whose text fails the ratio on its paper fails, and an unreadable palette says so', () => {
    const pale = journal().replace(/--w-ink:\s*#000000/i, '--w-ink: #EEEEEE');
    expect(check(JOURNAL, pale, 'contrast').passed).toBe(false);
    const none = journal().replace(/<style>[\s\S]*?<\/style>/, '');
    const result = check(JOURNAL, none, 'contrast');
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('色板读不出来');
  });

  test('fonts: a font outside the spec fails and is named', () => {
    const outside = journal('<p style="font-family: Georgia, serif">注</p>');
    const result = check(JOURNAL, outside, 'fonts');
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('Georgia');
    const mono = journal('<p style="font-family: var(--font-mono)">注</p>');
    expect(check(JOURNAL, mono, 'fonts').detail).toContain('system-mono');
  });

  test('fixed paper: the declaration is required, scrolling is refused, and the capture must fit the frame', () => {
    const themed = journal().replace(' data-nanoclaw-paper="fixed"', '');
    expect(check(JOURNAL, themed, 'fixedPaper')).toMatchObject({ passed: false });
    expect(check(JOURNAL, themed, 'fixedPaper').detail).toContain('data-nanoclaw-paper="fixed"');
    const scrolling = journal('<div style="overflow-x: auto">宽表</div>');
    expect(check(JOURNAL, scrolling, 'fixedPaper').detail).toContain('滚动');

    expect(check(JOURNAL, journal(), 'fixedPaper', { width: WIDGET_FRAME_WIDTH, height: 500 }).passed).toBe(true);
    const overflow = check(JOURNAL, journal(), 'fixedPaper', { width: 1200, height: 500 });
    expect(overflow.passed).toBe(false);
    expect(overflow.detail).toContain('1200px');
  });

  test('fixed paper: a portrait set must render within its aspect range', () => {
    const set = styleSet('thepaper');
    const [low, high] = set.format.aspect!;
    const choice: StyleChoice = { styleSetId: 'thepaper', variantId: null, category: 'ranking-grouping' };
    const html = variantSample(set, null);
    const width = 860;
    expect(check(choice, html, 'fixedPaper', { width, height: width * ((low + high) / 2) }).passed).toBe(true);
    for (const height of [width, width * (high + 0.1)]) {
      const result = check(choice, html, 'fixedPaper', { width, height });
      expect(result.passed).toBe(false);
      expect(result.detail).toContain('竖版');
      expect(result.detail).toContain((height / width).toFixed(2));
    }
    expect(check(JOURNAL, journal(), 'fixedPaper', { width, height: width * 2 }).passed).toBe(true);
  });

  test('paper: the declared paper must be the spec value, with no gradients', () => {
    const off = journal().replace(/--w-paper:\s*#FFFFFF/i, '--w-paper: #FAFAFA');
    const result = check(JOURNAL, off, 'paper');
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('#FAFAFA');
    expect(result.detail).toContain('#FFFFFF');
    const gradient = journal('<div style="background: linear-gradient(var(--w-paper), var(--w-ink))">渐变</div>');
    expect(check(JOURNAL, gradient, 'paper').detail).toContain('渐变');
    const svgGradient = journal('<svg><defs><linearGradient id="g"></linearGradient></defs></svg>');
    expect(check(JOURNAL, svgGradient, 'paper').passed).toBe(false);
  });

  test('color values: literals must be exact set values; a set color used only as a literal passes', () => {
    const near = journal('<svg><circle r="4" fill="#0072B3"/></svg>');
    const result = check(JOURNAL, near, 'colorValues');
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('#0072B3');
    expect(result.detail).toContain('不用近似色');
    const named = journal('<p style="color: red">红</p>');
    expect(check(JOURNAL, named, 'colorValues').detail).toContain('#FF0000');
    const leader = journal('<div style="height: 1px; background: #9a9a9a"></div>');
    expect(check(JOURNAL, leader, 'colorValues').passed).toBe(true);
    const wrongRole = journal().replace(/--w-accent:\s*#D55E00/i, '--w-accent: #E69F00');
    expect(check(JOURNAL, wrongRole, 'colorValues').detail).toContain('--w-accent 是 #E69F00，规格是 #D55E00');
  });

  test('type size: text under the minimum fails, and so does body text set tighter than the minimum line height', () => {
    const small = check(JOURNAL, journal('<span style="font-size: 12px">注</span>'), 'typeSize');
    expect(small.passed).toBe(false);
    expect(small.detail).toContain('12px');
    const svgSmall = check(JOURNAL, journal('<svg><text font-size="10">注</text></svg>'), 'typeSize');
    expect(svgSmall.detail).toContain('10px');
    const tight = check(JOURNAL, journal('<p style="font-size: 16px; line-height: 1.2">正文</p>'), 'typeSize');
    expect(tight.passed).toBe(false);
    expect(tight.detail).toContain('1.2');
    const heading = journal('<h2 style="font-size: 30px; line-height: 1.2">标题</h2>');
    expect(check(JOURNAL, heading, 'typeSize').passed).toBe(true);

    const nikkei: StyleChoice = { styleSetId: 'nikkei', variantId: null, category: 'quantity-comparison' };
    const undeclared = styledTestHtml('<p>正文</p>', { choice: nikkei }).replace(/; line-height: [\d.]+/, '');
    const result = check(nikkei, undeclared, 'typeSize');
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('没有声明行高');
  });

  test('icons: a set without icons refuses external resources and the icon library', () => {
    expect(check(JOURNAL, journal('<img src="https://example.test/a.png" alt="">'), 'icons').detail).toContain(
      '外部资源',
    );
    expect(
      check(JOURNAL, journal('<div style="background: url(https://example.test/a.png)"></div>'), 'icons').passed,
    ).toBe(false);
    expect(check(JOURNAL, journal(icon('person')), 'icons').detail).toContain('不用图标库');
  });

  test('icons: Isotype uses only library icons, no drawn paths, and at most three kinds', () => {
    const isotype = (body: string) => styledTestHtml(body, { choice: ISOTYPE });
    const names = ISOTYPE_ICONS.map((entry) => entry.name);
    const two = check(ISOTYPE, isotype(icon(names[0]!) + icon(names[0]!) + icon(names[1]!)), 'icons');
    expect(two.passed).toBe(true);
    expect(two.detail).toContain(names[0]);

    const unknown = check(ISOTYPE, isotype(icon('dragon')), 'icons');
    expect(unknown.passed).toBe(false);
    expect(unknown.detail).toContain('#iso-dragon');
    const drawn = isotype(`${icon(names[0]!)}<svg><path d="M0 0H4V4Z"/></svg>`);
    expect(check(ISOTYPE, drawn, 'icons').detail).toContain('自画');
    const many = isotype(
      names
        .slice(0, MAX_ISOTYPE_ICON_KINDS + 1)
        .map(icon)
        .join(''),
    );
    expect(check(ISOTYPE, many, 'icons').detail).toContain(`${MAX_ISOTYPE_ICON_KINDS + 1} 种图标`);
    expect(check(ISOTYPE, isotype('<p>没有图标</p>'), 'icons').passed).toBe(false);
  });

  test('icons: the artwork plate allows the museum image and nothing else', () => {
    const artwork = (body: string) => styledTestHtml(body, { choice: ARTWORK });
    expect(check(ARTWORK, artwork('<img src="https://museum.test/work.jpg" alt="作品">'), 'icons').passed).toBe(true);
    expect(check(ARTWORK, artwork(icon('person')), 'icons').passed).toBe(false);
    expect(check(ARTWORK, artwork('<iframe src="https://museum.test/"></iframe>'), 'icons').passed).toBe(false);
  });

  test('a failed run is described item by item with its label', () => {
    const html = journal('<span style="font-size: 12px; color: #123456">注</span>');
    expect(failed(JOURNAL, html)).toEqual(['colorValues', 'typeSize']);
    const message = describeFailedChecks(runStyleChecks(JOURNAL, html));
    expect(message).toContain('色值：');
    expect(message).toContain('字号行高：');
    expect(message).not.toContain('色板：');
  });

  test('the write-time color check names colors outside the set and accepts set colors', () => {
    expect(findStyleColorViolation(JOURNAL, journal('<p style="color: #9A9A9A">x</p>'))).toBeNull();
    expect(findStyleColorViolation(JOURNAL, journal('<p style="color: #123456">x</p>'))).toMatch(/^色值：.*#123456/);
  });
});

describe('every style set sample', () => {
  const samples = WIDGET_STYLE_SETS.flatMap((set) =>
    [null, ...(set.variable?.options ?? []).map((option) => option.id)].map((variantId) => ({
      label: `${set.id}${variantId ? `:${variantId}` : ''}`,
      choice: { styleSetId: set.id, variantId, category: 'quantity-comparison' } as StyleChoice,
      html: variantSample(set, variantId),
    })),
  );

  test.each(samples)('$label passes the Host checks', ({ choice, html }) => {
    expect(runStyleChecks(choice, html).filter((result) => !result.passed)).toEqual([]);
  });

  test.each(samples)('$label passes theme and contract validation as a style-set widget', ({ html }) => {
    expect(findWidgetThemeViolation(html, { styleSet: true })).toBeNull();
    expect(findFixedPaperViolation(html, true)).toBeNull();
    expect(findWidgetVisualContractViolation(html, undefined, { hasStyleSet: true })).toBeNull();
  });

  test('fixed paper is refused on a widget made without a style set', () => {
    const html = variantSample(styleSet('journal'), null);
    expect(findFixedPaperViolation(html, false)).toMatch(/style set/);
    expect(findWidgetVisualContractViolation(html, undefined, { hasStyleSet: false })).toMatch(/needs a style set/);
  });
});
