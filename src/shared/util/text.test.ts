import { describe, expect, it } from 'vitest';

import { capUtf8 } from './text.js';

const MARKER = '…[truncated]';
const MARKER_BYTES = Buffer.byteLength(MARKER, 'utf8');

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

describe('capUtf8 (marker-aware / strict)', () => {
  it('returns the input untouched when it is within the byte budget', () => {
    expect(capUtf8('hello', 100)).toBe('hello');
    expect(capUtf8('', 10)).toBe('');
  });

  it('returns the input untouched when it exactly hits the byte budget', () => {
    const s = 'x'.repeat(20);
    expect(bytes(s)).toBe(20);
    expect(capUtf8(s, 20)).toBe(s);
  });

  it('applies the marker only when truncation actually happened', () => {
    expect(capUtf8('short', 100).endsWith(MARKER)).toBe(false);
    const capped = capUtf8('a'.repeat(1000), 50);
    expect(capped.endsWith(MARKER)).toBe(true);
    expect(capped).not.toBe('a'.repeat(1000));
  });

  it('STRICT: the result byte length (marker included) never exceeds capBytes', () => {
    for (const cap of [20, 33, 50, 64, 128, 256]) {
      const capped = capUtf8('a'.repeat(5000), cap);
      expect(bytes(capped)).toBeLessThanOrEqual(cap);
      expect(capped.endsWith(MARKER)).toBe(true);
    }
  });

  it('does not split a multibyte character across the cut', () => {
    for (const cap of [20, 31, 47, 63, 100]) {
      const capped = capUtf8('你'.repeat(2000), cap);
      expect(bytes(capped)).toBeLessThanOrEqual(cap);
      expect(capped).not.toContain('�');
      expect(Buffer.from(capped, 'utf8').toString('utf8')).toBe(capped);
      const body = capped.slice(0, capped.length - MARKER.length);
      expect(bytes(body) % 3).toBe(0);
    }
  });

  it('leaves room for the marker: body bytes ≤ capBytes − markerBytes', () => {
    const cap = 40;
    const capped = capUtf8('a'.repeat(500), cap);
    const body = capped.slice(0, capped.length - MARKER.length);
    expect(bytes(body)).toBeLessThanOrEqual(cap - MARKER_BYTES);
  });
});
