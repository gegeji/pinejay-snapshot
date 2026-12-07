import { describe, expect, it } from 'vitest';

import { measureChannelLength, splitMarkdownForDelivery } from './delivery.js';

describe('measureChannelLength', () => {
  it.each([
    ['hello', 'utf16', 5],
    ['😀😀', 'utf16', 4],
    ['😀😀', 'codepoint', 2],
    ['你好', 'utf8-byte', 6],
    ['你好', 'utf16', 2],
  ] as const)('measures %s as %s length %i', (text, unit, expected) => {
    expect(measureChannelLength(text, unit)).toBe(expected);
  });
});

describe('splitMarkdownForDelivery — no-op cases', () => {
  it.each([
    ['text already within the limit', 'short text', 100],
    ['several short paragraphs within the limit', 'para one.\n\npara two.\n\npara three.', 1000],
    ['maxLength <= 0', 'anything', 0],
  ])('returns %s unchanged', (_label, text, maxLength) => {
    expect(splitMarkdownForDelivery(text, maxLength, 'utf16')).toEqual([text]);
  });
});

describe('splitMarkdownForDelivery — paragraph packing', () => {
  it('splits on a paragraph boundary once the limit is exceeded', () => {
    const p1 = 'a'.repeat(50);
    const p2 = 'b'.repeat(50);
    const text = `${p1}\n\n${p2}`;
    const chunks = splitMarkdownForDelivery(text, 60, 'utf16');
    expect(chunks).toEqual([p1, p2]);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(60);
  });

  it('every chunk stays within maxLength for a long multi-paragraph document', () => {
    const paragraphs = Array.from({ length: 20 }, (_, i) => `Paragraph ${i}: ${'x'.repeat(30)}`);
    const text = paragraphs.join('\n\n');
    const chunks = splitMarkdownForDelivery(text, 120, 'utf16');
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(120);
    for (const p of paragraphs) expect(chunks.some((c) => c.includes(p))).toBe(true);
  });
});

describe('splitMarkdownForDelivery — code fences never cut mid-block when avoidable', () => {
  it('keeps a code fence that fits in one chunk intact, splitting AROUND it', () => {
    const before = 'intro text '.repeat(5).trim();
    const fence = ['```js', 'function hi() {', "  return 'hi';", '}', '```'].join('\n');
    const after = 'outro text '.repeat(5).trim();
    const text = `${before}\n\n${fence}\n\n${after}`;
    const chunks = splitMarkdownForDelivery(text, before.length + 5, 'utf16');
    const fenceChunk = chunks.find((c) => c.includes('```js'));
    expect(fenceChunk).toBeDefined();
    expect(fenceChunk).toContain(fence);
  });

  it('hard-splits an oversized code fence on LINE boundaries, never mid-line', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i} of the fence body`);
    const fence = ['```'].concat(lines).concat(['```']).join('\n');
    const chunks = splitMarkdownForDelivery(fence, 40, 'utf16');
    expect(chunks.length).toBeGreaterThan(1);
    const reassembledLines = chunks.flatMap((c) => c.split('\n'));
    for (const line of ['```', ...lines, '```']) {
      expect(reassembledLines).toContain(line);
    }
  });
});

describe('splitMarkdownForDelivery — tables never cut mid-block when avoidable', () => {
  it('keeps a markdown table intact, splitting AROUND it', () => {
    const before = 'x'.repeat(40);
    const table = ['| a | b |', '|:--|--:|', '| 1 | 2 |', '| 3 | 4 |'].join('\n');
    const after = 'y'.repeat(40);
    const text = `${before}\n\n${table}\n\n${after}`;
    const chunks = splitMarkdownForDelivery(text, 45, 'utf16');
    const tableChunk = chunks.find((c) => c.includes('|:--|--:|'));
    expect(tableChunk).toBeDefined();
    expect(tableChunk).toContain(table);
  });

  it('hard-splits an oversized table on row boundaries, never mid-row', () => {
    const rows = Array.from({ length: 8 }, (_, i) => `| row ${i} | value ${i} |`);
    const table = rows.join('\n');
    const chunks = splitMarkdownForDelivery(table, 30, 'utf16');
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      for (const line of c.split('\n')) {
        expect(line.startsWith('|') && line.endsWith('|')).toBe(true);
      }
    }
    const reassembledLines = chunks.flatMap((c) => c.split('\n'));
    for (const row of rows) expect(reassembledLines).toContain(row);
  });
});

describe('splitMarkdownForDelivery — last-resort hard cut', () => {
  it('hard-cuts a single line that alone exceeds maxLength', () => {
    const text = 'a'.repeat(500);
    const chunks = splitMarkdownForDelivery(text, 100, 'utf16');
    expect(chunks.length).toBe(5);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    expect(chunks.join('')).toBe(text);
  });

  it('codepoint-unit hard cut never splits a surrogate pair', () => {
    const text = '😀'.repeat(50);
    const chunks = splitMarkdownForDelivery(text, 10, 'codepoint');
    for (const c of chunks) {
      expect(Array.from(c).length).toBeLessThanOrEqual(10);
      expect(c).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(chunks.join('')).toBe(text);
  });
});
