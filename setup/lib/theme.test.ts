import { afterEach, describe, expect, it, vi } from 'vitest';

import { dimWrap, fitToWidth, wrapForGutter } from './theme.js';

const originalColumns = process.stdout.columns;

function setColumns(n: number | undefined): void {
  Object.defineProperty(process.stdout, 'columns', {
    value: n,
    configurable: true,
  });
}

afterEach(() => {
  setColumns(originalColumns);
});

const ANSI_RE = /\x1b\[[0-9;]*m/g;
function plain(s: string): string {
  return s.replace(ANSI_RE, '');
}

describe('wrapForGutter', () => {
  it('leaves short lines untouched', () => {
    setColumns(80);
    expect(wrapForGutter('short line', 4)).toBe('short line');
  });

  it('wraps long lines at word boundaries within the gutter-adjusted width', () => {
    setColumns(40);
    const text = 'one two three four five six seven eight nine ten eleven twelve';
    const wrapped = wrapForGutter(text, 10);
    const lines = wrapped.split('\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(30);
    }
    expect(lines.join(' ')).toBe(text);
  });

  it('never drops below the 30-column floor even with a huge gutter', () => {
    setColumns(40);
    const longWord = 'a'.repeat(50);
    const wrapped = wrapForGutter(longWord, 1000);
    expect(wrapped).toBe(longWord);
  });

  it('wraps each embedded line independently, preserving blank lines', () => {
    setColumns(40);
    const text = 'first line\n\nsecond line here that is fairly long indeed';
    const wrapped = wrapForGutter(text, 10);
    const lines = wrapped.split('\n');
    expect(lines[1]).toBe('');
  });

  it('falls back to 80 columns when the terminal reports none (piped output)', () => {
    setColumns(undefined);
    const text = Array(30).fill('word').join(' ');
    const wrapped = wrapForGutter(text, 4);
    const lines = wrapped.split('\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });
});

describe('dimWrap', () => {
  it('produces the same visible text as wrapForGutter, line by line', () => {
    setColumns(50);
    const text = 'alpha beta gamma delta epsilon zeta eta theta iota';
    const wrapped = wrapForGutter(text, 6);
    const dimmed = dimWrap(text, 6);
    const wrappedLines = wrapped.split('\n');
    const dimmedLines = dimmed.split('\n').map(plain);
    expect(dimmedLines).toEqual(wrappedLines);
  });
});

describe('fitToWidth', () => {
  it('leaves a label untouched when it fits the reserved budget', () => {
    setColumns(80);
    expect(fitToWidth('short label', ' (5s)')).toBe('short label');
  });

  it('truncates with an ellipsis once base + reserved suffix exceeds the terminal width', () => {
    setColumns(30);
    const base = 'a'.repeat(40);
    const fitted = fitToWidth(base, ' (999s)');
    expect(fitted.endsWith('…')).toBe(true);
    expect(fitted.length).toBe(20);
  });

  it('reserves more room for a longer suffix, shrinking the usable budget', () => {
    setColumns(30);
    const base = 'a'.repeat(40);
    const shortSuffix = fitToWidth(base, ' (1s)');
    const longSuffix = fitToWidth(base, ' (999s)');
    expect(longSuffix.length).toBeLessThanOrEqual(shortSuffix.length);
  });

  it('never shrinks the budget below the 20-column floor', () => {
    setColumns(10);
    const base = 'a'.repeat(40);
    const fitted = fitToWidth(base, ' (999s)');
    expect(fitted.length).toBe(20);
  });
});

describe('color gating (module-load env branches)', () => {
  const originalIsTTY = process.stdout.isTTY;
  const originalNoColor = process.env.NO_COLOR;
  const originalColorterm = process.env.COLORTERM;

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: originalIsTTY,
      configurable: true,
    });
    if (originalNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = originalNoColor;
    if (originalColorterm === undefined) delete process.env.COLORTERM;
    else process.env.COLORTERM = originalColorterm;
    vi.resetModules();
  });

  it('emits plain text (no ANSI) when stdout is not a TTY', async () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
    delete process.env.NO_COLOR;
    vi.resetModules();
    const { brand, brandBold, brandChip } = await import('./theme.js');
    expect(brand('x')).toBe('x');
    expect(brandBold('x')).toBe('x');
    expect(brandChip('x')).toBe('x');
  });

  it('emits plain text when NO_COLOR is set even on a TTY', async () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    process.env.NO_COLOR = '1';
    vi.resetModules();
    const { brand } = await import('./theme.js');
    expect(brand('x')).toBe('x');
  });

  it('emits 24-bit truecolor escapes when the TTY advertises COLORTERM=truecolor', async () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    delete process.env.NO_COLOR;
    process.env.COLORTERM = 'truecolor';
    vi.resetModules();
    const { brand } = await import('./theme.js');
    expect(brand('x')).toBe('\x1b[38;2;43;183;206mx\x1b[0m');
  });

  it('falls back to kleur 16-color cyan on a plain TTY without truecolor support', async () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    delete process.env.NO_COLOR;
    delete process.env.COLORTERM;
    vi.resetModules();
    const { brand } = await import('./theme.js');
    expect(brand('x')).not.toBe('\x1b[38;2;43;183;206mx\x1b[0m');
  });
});
