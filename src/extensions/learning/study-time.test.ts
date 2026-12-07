import { describe, expect, it } from 'vitest';

import { STUDY_GAP_LIMIT_MS, sumStudyGaps } from './study-time.js';

const MIN = 60_000;

describe('sumStudyGaps', () => {
  it('adds gaps of up to ten minutes and treats a longer gap as a break', () => {
    const base = 1_000_000_000_000;
    const times = [0, 4, 14, 25, 28].map((m) => base + m * MIN);
    expect(sumStudyGaps(times, base - MIN)).toBe(17 * MIN);
    expect(STUDY_GAP_LIMIT_MS).toBe(10 * MIN);
  });

  it('ignores messages before the window and does not bridge into it', () => {
    const base = 1_000_000_000_000;
    const times = [base - 3 * MIN, base + 2 * MIN, base + 5 * MIN];
    expect(sumStudyGaps(times, base)).toBe(3 * MIN);
  });

  it('is order independent and counts a lone message as no time', () => {
    const base = 1_000_000_000_000;
    expect(sumStudyGaps([base + 6 * MIN, base, base + 3 * MIN], base)).toBe(6 * MIN);
    expect(sumStudyGaps([base], base)).toBe(0);
  });
});
