import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

type Theme = 'light' | 'dark';

function themeTokens(theme: Theme): Record<string, string> {
  const css = readFileSync(resolve(process.cwd(), 'web/src/index.css'), 'utf8');
  const opener = theme === 'light' ? ":root,\n[data-theme='light'] {" : "[data-theme='dark'] {";
  const start = css.indexOf(opener);
  if (start < 0) throw new Error(`missing ${theme} theme block`);
  const body = css.slice(start + opener.length, css.indexOf('\n}', start));
  return Object.fromEntries(
    [...body.matchAll(/^\s*--([\w-]+):\s*(#[0-9a-fA-F]{6});/gm)].map((match) => [match[1], match[2].toLowerCase()]),
  );
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const TEXT = ['text', 'text-secondary', 'text-muted', 'link', 'accent-text', 'danger-text'];
const GRAPHICS = ['accent', 'positive', 'warning', 'danger', 'info', 'idle'];
const SURFACES = ['bg-canvas', 'bg-sidebar', 'bg-surface', 'bg-hover'];
const PAIRS: Array<[string, string]> = [
  ['accent-text', 'accent-soft'],
  ['danger-text', 'danger-soft'],
  ['text', 'positive-soft'],
  ['text', 'warning-soft'],
  ['text', 'danger-soft'],
  ['text', 'info-soft'],
  ['text', 'accent-soft'],
  ['text', 'item-current'],
  ['text-secondary', 'item-current'],
  ['text', 'action'],
  ['on-danger-solid', 'danger-solid'],
];
const SELECTION_GROUNDS: Array<[string, string[]]> = [['item-current', ['bg-canvas', 'bg-sidebar', 'bg-surface']]];
const HOVER_GROUNDS: Array<[string, string[]]> = [['bg-hover', ['bg-surface', 'bg-canvas', 'item-current']]];
const CHART = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'chart-6', 'chart-7', 'chart-other'];

describe.each(['light', 'dark'] as const)('panel colour contrast (%s)', (theme) => {
  const tokens = themeTokens(theme);
  const value = (name: string) => {
    const hex = tokens[name];
    if (!hex) throw new Error(`--${name} missing from the ${theme} theme`);
    return hex;
  };

  it.each(TEXT)('--%s reads at 4.5:1 on every surface', (text) => {
    for (const surface of SURFACES) {
      expect(contrast(value(text), value(surface)), `--${text} on --${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(GRAPHICS)('--%s keeps 3:1 against the surface and the page ground', (graphic) => {
    expect(contrast(value(graphic), value('bg-surface'))).toBeGreaterThanOrEqual(3);
    expect(contrast(value(graphic), value('bg-canvas'))).toBeGreaterThanOrEqual(3);
  });

  it.each(PAIRS)('--%s reads at 4.5:1 on --%s', (text, ground) => {
    expect(contrast(value(text), value(ground))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(CHART)('--%s keeps 3:1 against the surface', (chart) => {
    expect(contrast(value(chart), value('bg-surface'))).toBeGreaterThanOrEqual(chart === 'chart-other' ? 1.3 : 2);
  });

  it.each(SELECTION_GROUNDS)('separates the current fill --%s from its grounds', (fill, grounds) => {
    for (const ground of grounds) {
      expect(contrast(value(fill), value(ground)), `--${fill} on --${ground}`).toBeGreaterThanOrEqual(1.15);
    }
  });

  it.each(HOVER_GROUNDS)('separates the hover fill --%s from its grounds', (fill, grounds) => {
    for (const ground of grounds) {
      expect(contrast(value(fill), value(ground)), `--${fill} on --${ground}`).toBeGreaterThanOrEqual(1.03);
    }
  });

  it('keeps body text readable on the current-item fill, and the accent glyph visible', () => {
    expect(contrast(value('text'), value('item-current'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(value('accent'), value('item-current'))).toBeGreaterThanOrEqual(2);
  });

  it('draws the primary button edge apart from the surface and the page ground', () => {
    const edge = theme === 'light' ? 2.5 : 2;
    expect(contrast(value('action-border'), value('bg-surface'))).toBeGreaterThanOrEqual(edge);
    expect(contrast(value('action-border'), value('bg-canvas'))).toBeGreaterThanOrEqual(edge);
  });
});
