import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('OccurrenceParts colours', () => {
  it('uses only colour utilities that index.css defines, so the sticky header is opaque', () => {
    const source = read('web/src/pages/chronicle/OccurrenceParts.tsx');
    const css = read('web/src/index.css');
    const notColours = new Set(['center', 'dashed', 'solid', 'b', 't', 'l', 'r', 'x', 'y', 'inherit', 'transparent']);
    const used = [...source.matchAll(/(?<![\w-])(?:bg|text|border)-([a-z][a-z-]*)(?![\w-]*\])/g)]
      .map((m) => m[1])
      .filter((name) => !notColours.has(name));
    expect(used).toContain('canvas');
    const missing = [...new Set(used)].filter((name) => !new RegExp(`--color-${name}:`).test(css));
    expect(missing).toEqual([]);
    expect(source).toMatch(/sticky top-0[^'"]*bg-canvas/);
  });
});
