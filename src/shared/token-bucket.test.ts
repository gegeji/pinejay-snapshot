import { describe, it, expect, vi, afterEach } from 'vitest';

import { TokenBucket } from './token-bucket.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('TokenBucket', () => {
  it('starts full and lets the first rpmLimit consume() calls succeed', () => {
    const bucket = new TokenBucket(5);
    for (let i = 0; i < 5; i++) {
      expect(bucket.consume()).toBe(true);
    }
  });

  it('returns false when the bucket is exhausted within the same instant', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-05T00:00:00Z'));
    const bucket = new TokenBucket(2);
    expect(bucket.consume()).toBe(true);
    expect(bucket.consume()).toBe(true);
    expect(bucket.consume()).toBe(false);
  });

  it('refills tokens continuously over time at rpmLimit/60 per second', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-05T00:00:00Z'));
    const bucket = new TokenBucket(60);
    for (let i = 0; i < 60; i++) bucket.consume();
    expect(bucket.consume()).toBe(false);

    vi.setSystemTime(new Date('2026-05-05T00:00:30Z'));
    let granted = 0;
    while (bucket.consume()) granted++;
    expect(granted).toBeGreaterThanOrEqual(29);
    expect(granted).toBeLessThanOrEqual(31);
  });

  it('caps refilled tokens at rpmLimit (no overfilling above the cap)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-05T00:00:00Z'));
    const bucket = new TokenBucket(10);
    vi.setSystemTime(new Date('2026-05-05T01:00:00Z'));
    let granted = 0;
    while (bucket.consume()) granted++;
    expect(granted).toBe(10);
  });

  it('drain() empties the bucket immediately and consume() returns false until time passes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-05T00:00:00Z'));
    const bucket = new TokenBucket(60);
    bucket.drain();
    expect(bucket.consume()).toBe(false);

    vi.setSystemTime(new Date('2026-05-05T00:00:01Z'));
    expect(bucket.consume()).toBe(true);
  });
});
