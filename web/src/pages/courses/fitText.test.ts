import { describe, expect, it } from 'vitest';

import { fitText } from './fitText';

const measure = (text: string) => [...text].length * 10;

describe('fitText', () => {
  it('keeps text that fits', () => {
    expect(fitText('四层设计', 40, measure)).toBe('四层设计');
  });

  it('cuts to the longest start that fits with its ellipsis, leaving no gap before what follows', () => {
    expect(fitText('四层设计与匹配证据', 60, measure)).toBe('四层设计与…');
    expect(measure(fitText('四层设计与匹配证据', 60, measure))).toBeLessThanOrEqual(60);
  });

  it('falls back to the ellipsis alone, or nothing when there is no room', () => {
    expect(fitText('四层设计', 10, measure)).toBe('…');
    expect(fitText('四层设计', 0, measure)).toBe('');
  });
});
