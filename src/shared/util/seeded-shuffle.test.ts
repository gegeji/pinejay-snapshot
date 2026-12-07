import { describe, expect, it } from 'vitest';

import { seededShuffle } from './seeded-shuffle.js';

describe('seededShuffle', () => {
  const input = Array.from({ length: 20 }, (_, i) => i);

  it('is deterministic: same seed → same order', () => {
    expect(seededShuffle(input, 'abc')).toEqual(seededShuffle(input, 'abc'));
  });

  it('different seeds → different order', () => {
    expect(seededShuffle(input, 'abc')).not.toEqual(seededShuffle(input, 'xyz'));
  });

  it('is a permutation (same multiset) and does not mutate the input', () => {
    const copy = input.slice();
    const out = seededShuffle(input, 'seed-1');
    expect(input).toEqual(copy); // non-mutating
    expect([...out].sort((a, b) => a - b)).toEqual(copy); // permutation
  });

  it('handles empty and single-element arrays', () => {
    expect(seededShuffle([], 's')).toEqual([]);
    expect(seededShuffle([42], 's')).toEqual([42]);
  });
});
