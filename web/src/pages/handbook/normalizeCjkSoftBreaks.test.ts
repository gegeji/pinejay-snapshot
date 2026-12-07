import { describe, expect, it } from 'vitest';

import { normalizeCjkSoftBreaksInText } from './normalizeCjkSoftBreaks';

describe('normalizeCjkSoftBreaksInText', () => {
  it('removes soft breaks beside CJK text', () => {
    expect(normalizeCjkSoftBreaksInText('中文\n段落')).toBe('中文段落');
    expect(normalizeCjkSoftBreaksInText('中文\nRuntime')).toBe('中文Runtime');
    expect(normalizeCjkSoftBreaksInText('Runtime\n中文')).toBe('Runtime中文');
    expect(normalizeCjkSoftBreaksInText('かな\nカナ')).toBe('かなカナ');
  });

  it('keeps a word boundary between Latin words', () => {
    expect(normalizeCjkSoftBreaksInText('Runtime\nBoard')).toBe('Runtime Board');
  });
});
