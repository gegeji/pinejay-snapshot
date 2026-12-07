import { describe, expect, test } from 'vitest';

import {
  deriveDarkColor,
  findPaletteContrastViolation,
  normalizeWidgetPalette,
  parseWidgetPalette,
  stripPaletteDeclarations,
} from './palette.js';

describe('parseWidgetPalette', () => {
  test('returns null when no palette is declared', () => {
    const result = parseWidgetPalette('<div style="color:var(--foreground)">x</div>');
    expect('palette' in result && result.palette).toBeNull();
  });

  test('parses a complete light-dark palette', () => {
    const html = `<style>:root{
      --w-paper: light-dark(#faf8f5, #1a1815);
      --w-ink: light-dark(#2a2520, #e8e3dd);
      --w-ink-muted: light-dark(#6a6560, #a8a39d);
      --w-rule: light-dark(#d0cbc5, #3a3530);
      --w-accent: light-dark(#c04030, #e07060);
    }</style><p>x</p>`;
    const result = parseWidgetPalette(html);
    expect('palette' in result && result.palette?.roles.size).toBe(5);
    expect('palette' in result && result.palette?.roles.get('paper')?.derived).toBe(false);
  });

  test('derives dark from a light-only declaration', () => {
    const html =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#2a2520;--w-ink-muted:#6a6560;--w-rule:#d0cbc5;--w-accent:#c04030}</style>';
    const result = parseWidgetPalette(html);
    expect('palette' in result && result.palette?.roles.get('paper')?.derived).toBe(true);
    expect('palette' in result && result.palette?.roles.get('paper')?.dark).toBeDefined();
  });

  test('rejects missing required roles', () => {
    const html = '<style>:root{--w-paper:#fff;--w-ink:#000}</style>';
    const result = parseWidgetPalette(html);
    expect('error' in result && result.error).toMatch(/--w-ink-muted/);
  });

  test('rejects an unknown role', () => {
    const html =
      '<style>:root{--w-paper:#fff;--w-ink:#000;--w-ink-muted:#666;--w-rule:#ccc;--w-accent:#f00;--w-unknown:#0f0}</style>';
    const result = parseWidgetPalette(html);
    expect('error' in result && result.error).toMatch(/--w-unknown/);
  });

  test('rejects duplicate declarations', () => {
    const html =
      '<style>:root{--w-paper:#fff;--w-paper:#eee;--w-ink:#000;--w-ink-muted:#666;--w-rule:#ccc;--w-accent:#f00}</style>';
    const result = parseWidgetPalette(html);
    expect('error' in result && result.error).toMatch(/more than once/);
  });

  test('allows var() aliasing', () => {
    const html =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#2a2520;--w-ink-muted:#6a6560;--w-rule:var(--w-ink-muted);--w-accent:#c04030}</style>';
    const result = parseWidgetPalette(html);
    expect('palette' in result && result.palette?.roles.get('rule')?.light).toBeDefined();
  });

  test('rejects self-reference', () => {
    const html =
      '<style>:root{--w-paper:#fff;--w-ink:var(--w-ink);--w-ink-muted:#666;--w-rule:#ccc;--w-accent:#f00}</style>';
    const result = parseWidgetPalette(html);
    expect('error' in result && result.error).toMatch(/refers to itself/);
  });

  test('rejects transparent colors', () => {
    const html =
      '<style>:root{--w-paper:rgba(255,255,255,0.9);--w-ink:#000;--w-ink-muted:#666;--w-rule:#ccc;--w-accent:#f00}</style>';
    const result = parseWidgetPalette(html);
    expect('error' in result && result.error).toMatch(/opaque/);
  });
});

describe('findPaletteContrastViolation', () => {
  test('passes when all pairs meet the threshold', () => {
    const html =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#1a1510;--w-ink-muted:#5a4f42;--w-rule:#8a7a68;--w-accent:#b0412e}</style>';
    const result = parseWidgetPalette(html);
    expect('palette' in result && result.palette && findPaletteContrastViolation(result.palette)).toBeNull();
  });

  test('fails when ink-on-paper contrast is too low in light mode', () => {
    const html =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#c0bbb5;--w-ink-muted:#6a6560;--w-rule:#8a7a68;--w-accent:#b0412e}</style>';
    const result = parseWidgetPalette(html);
    expect('palette' in result && result.palette && findPaletteContrastViolation(result.palette)).toMatch(/light mode/);
  });

  test('fails when explicit dark values have low contrast', () => {
    const html =
      '<style>:root{--w-paper:light-dark(#fafafa,#1a1a1a);--w-ink:light-dark(#1a1a1a,#2a2a2a);--w-ink-muted:light-dark(#3a3a3a,#3a3a3a);--w-rule:light-dark(#5a5a5a,#4a4a4a);--w-accent:light-dark(#7a7a7a,#6a6a6a)}</style>';
    const result = parseWidgetPalette(html);
    const violation = 'palette' in result && result.palette && findPaletteContrastViolation(result.palette);
    expect(violation).toBeTruthy();
    expect(violation).toMatch(/dark mode/);
  });

  test('checks surface when declared', () => {
    const html =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#1a1510;--w-ink-muted:#5a4f42;--w-rule:#8a7a68;--w-accent:#b0412e;--w-surface:#e8e3dd}</style>';
    const result = parseWidgetPalette(html);
    expect('palette' in result && result.palette && findPaletteContrastViolation(result.palette)).toBeNull();
  });
});

describe('normalizeWidgetPalette', () => {
  test('rewrites light-only roles as explicit light-dark()', () => {
    const html =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#2a2520;--w-ink-muted:#6a6560;--w-rule:#8a7a68;--w-accent:#b0412e}</style><p>x</p>';
    const normalized = normalizeWidgetPalette(html);
    expect(normalized).toMatch(/--w-paper: light-dark\(#faf8f5, #[0-9a-f]{6}\)/);
    expect(normalized).toMatch(/--w-accent: light-dark\(#b0412e, #[0-9a-f]{6}\)/);
  });

  test('is idempotent: leaves explicit light-dark() unchanged', () => {
    const html =
      '<style>:root{--w-paper: light-dark(#faf8f5, #1a1815);--w-ink:#2a2520;--w-ink-muted:#6a6560;--w-rule:#8a7a68;--w-accent:#b0412e}</style>';
    const once = normalizeWidgetPalette(html);
    const twice = normalizeWidgetPalette(once);
    expect(once).toBe(twice);
  });

  test('leaves var() aliases unchanged', () => {
    const html =
      '<style>:root{--w-paper:#fff;--w-ink:#000;--w-ink-muted:#666;--w-rule:var(--w-ink-muted);--w-accent:#f00}</style>';
    const normalized = normalizeWidgetPalette(html);
    expect(normalized).toMatch(/--w-rule:var\(--w-ink-muted\)/);
  });

  test('does nothing when no palette is declared', () => {
    const html = '<div style="color:var(--foreground)">x</div>';
    expect(normalizeWidgetPalette(html)).toBe(html);
  });
});

describe('stripPaletteDeclarations', () => {
  test('removes --w-* from :root', () => {
    const css = ':root{--w-paper:#fff;--w-ink:#000;color:var(--foreground)}';
    const stripped = stripPaletteDeclarations(css);
    expect(stripped).not.toMatch(/--w-/);
    expect(stripped).toMatch(/color:var\(--foreground\)/);
  });

  test('preserves --w-* outside :root', () => {
    const css = '.card{--w-paper:#fff;color:var(--w-paper)}';
    const stripped = stripPaletteDeclarations(css);
    expect(stripped).toMatch(/--w-paper:#fff/);
  });
});

describe('deriveDarkColor', () => {
  test('mirrors lightness for paper', () => {
    const light = { mode: 'oklch' as const, l: 0.95, c: 0.02, h: 60 };
    const dark = deriveDarkColor(light);
    expect(dark.mode).toBe('oklch');
    if ('l' in dark) {
      expect(dark.l).toBeLessThan(0.21);
      expect(dark.l).toBeGreaterThan(0.14);
    }
  });

  test('lowers chroma', () => {
    const light = { mode: 'oklch' as const, l: 0.5, c: 0.2, h: 30 };
    const dark = deriveDarkColor(light);
    if ('c' in dark) {
      expect(dark.c).toBeLessThan(light.c);
    }
  });

  test('preserves hue', () => {
    const light = { mode: 'oklch' as const, l: 0.6, c: 0.15, h: 120 };
    const dark = deriveDarkColor(light);
    if ('h' in dark) {
      expect(dark.h).toBeCloseTo(120, 1);
    }
  });
});
