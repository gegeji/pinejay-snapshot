import { describe, expect, it } from 'vitest';

import { decodePathSegment } from './url-path.js';

describe('decodePathSegment', () => {
  it('decodes an ordinary escaped segment', () => {
    expect(decodePathSegment('er%3Aabc')).toBe('er:abc');
    expect(decodePathSegment('%E4%B8%AD%E6%96%87')).toBe('中文');
    expect(decodePathSegment('plain')).toBe('plain');
  });

  it('returns null for every malformed percent-escape shape instead of throwing', () => {
    for (const bad of ['%', '%G', '%GG', '%E0%A4%A', 'ok/%zz', '%C0%80%']) {
      expect(decodePathSegment(bad)).toBeNull();
    }
  });
});
