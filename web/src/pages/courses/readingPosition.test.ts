import { describe, expect, it } from 'vitest';

import { readingSectionId } from './readingPosition';

const dividers = [
  { id: 'a', top: -900 },
  { id: 'b', top: -20 },
  { id: 'c', top: 400 },
];

describe('readingSectionId', () => {
  it('picks the last divider that has reached the reading line', () => {
    expect(readingSectionId(dividers, 24, false)).toBe('b');
    expect(
      readingSectionId(
        [
          { id: 'a', top: -900 },
          { id: 'b', top: 10 },
          { id: 'c', top: 400 },
        ],
        24,
        false,
      ),
    ).toBe('b');
  });

  it('is the first lesson before any divider has arrived', () => {
    expect(
      readingSectionId(
        [
          { id: 'a', top: 300 },
          { id: 'b', top: 900 },
        ],
        24,
        false,
      ),
    ).toBe('a');
  });

  it('is the newest lesson at the end of the conversation', () => {
    expect(readingSectionId(dividers, 24, true)).toBe('c');
  });

  it('has nothing to read without dividers', () => {
    expect(readingSectionId([], 24, false)).toBeNull();
  });
});
