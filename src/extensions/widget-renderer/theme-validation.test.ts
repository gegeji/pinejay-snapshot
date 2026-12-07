import { describe, expect, test } from 'vitest';

import { findWidgetThemeViolation } from './theme-validation.js';

describe('findWidgetThemeViolation', () => {
  test('allows semantic theme tokens and adaptive SVG ramp classes', () => {
    const html =
      '<div style="background:var(--card);color:var(--card-foreground);border:1px solid var(--border);font-family:var(--font-sans)"><svg><g class="c-mauve"><rect /></g></svg></div>';
    expect(findWidgetThemeViolation(html)).toBeNull();
  });

  test('rejects an independent font stack', () => {
    expect(findWidgetThemeViolation('<style>h1 { font-family: "Songti SC", serif; }</style><h1>x</h1>')).toMatch(
      /not available/,
    );
  });

  test.each(['<style>strong { font-weight: 700 }</style><strong>x</strong>', '<div style="font-weight:500">x</div>'])(
    'rejects non-binary CJK font weights: %s',
    (html) => {
      expect(findWidgetThemeViolation(html)).toMatch(/binary CJK weight contract/);
    },
  );

  test('rejects ambiguous font-weight keywords', () => {
    expect(
      findWidgetThemeViolation('<style>.title { font: bold 16px var(--font-sans) }</style><h1 class="title">x</h1>'),
    ).toMatch(/ambiguous/);
  });

  test('an unrelated library link cannot grant system fonts a synthesized weight', () => {
    const html =
      '<link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0/font.css">' +
      '<div style="font-family:var(--font-sans);font-weight:700">Text</div>';
    expect(findWidgetThemeViolation(html)).toMatch(/binary CJK weight contract/);
  });

  test.each(['rel="preload"', 'rel="stylesheet" disabled', 'rel="stylesheet" media="print"'])(
    'rejects a font link that does not load its faces: %s',
    (attrs) => {
      expect(findWidgetThemeViolation(`<link ${attrs} href="/assets/fonts/noto-sans-sc/5.3.0/font.css">`)).toMatch(
        /enabled rel/,
      );
    },
  );

  test.each([
    '<style>p { font-weight: 400 }</style><p>x</p>',
    '<style>strong { font-weight: 600 }</style><strong>x</strong>',
    '<style>.title { font: 600 16px var(--font-sans) }</style><h1 class="title">x</h1>',
  ])('allows the W3/W6 contract: %s', (html) => {
    expect(findWidgetThemeViolation(html)).toBeNull();
  });

  test('rejects legacy fixed HTML ramp swatches', () => {
    expect(findWidgetThemeViolation('<div class="c-blue-100">x</div>')).toMatch(/must not use fixed c-\*-/);
    expect(findWidgetThemeViolation('<div class="c-purple-700">x</div>')).toMatch(/must not use fixed c-\*-/);
  });

  test.each([
    '<div style="background:#f5f6f3">x</div>',
    '<style>.card { color: rgb(31, 36, 33) }</style><div>x</div>',
    '<div style="border-color: white">x</div>',
    '<svg><rect fill="#ffffff" /></svg>',
  ])('rejects literal colors: %s', (html) => {
    expect(findWidgetThemeViolation(html)).toMatch(/literal.*color/);
  });

  test('does not mistake ordinary text containing a hash for CSS', () => {
    expect(findWidgetThemeViolation('<p>See #f00 in the ticket discussion.</p>')).toBeNull();
  });
});
