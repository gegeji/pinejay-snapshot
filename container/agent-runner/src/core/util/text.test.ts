import { describe, expect, it } from 'bun:test';

import { capUtf8, TRUNCATION_MARKER } from './text.js';

describe('capUtf8', () => {
  it('returns the input untouched when it already fits', () => {
    expect(capUtf8('hello', 500)).toBe('hello');
    const eight = 'abcdefgh';
    expect(capUtf8(eight, Buffer.byteLength(eight, 'utf8'))).toBe(eight);
  });

  it('never exceeds the cap, marker included', () => {
    for (const cap of [20, 64, 500]) {
      const out = capUtf8('x'.repeat(4000), cap);
      expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(cap);
      expect(out.endsWith(TRUNCATION_MARKER)).toBe(true);
    }
  });

  it('counts bytes, not characters, for multi-byte text', () => {
    const out = capUtf8('中'.repeat(1000), 120);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(120);
  });

  it('terminates when the cap is smaller than the marker itself', () => {
    expect(capUtf8('abcdef', 1)).toBe(TRUNCATION_MARKER);
  });
});
