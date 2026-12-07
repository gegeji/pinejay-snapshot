import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyDelayedDeliveryPrefix,
  computeRetryDelayMs,
  nextRetryIso,
  summarizeDeliveryError,
} from './delivery-retry.js';

const HOUR_MS = 60 * 60 * 1000;
const CAP_MS = 24 * HOUR_MS;

describe('delivery retry backoff', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the fixed table for the first six attempts', () => {
    expect(computeRetryDelayMs(1, 0)).toBe(10_000);
    expect(computeRetryDelayMs(2, 0)).toBe(30_000);
    expect(computeRetryDelayMs(3, 0)).toBe(120_000);
    expect(computeRetryDelayMs(4, 0)).toBe(300_000);
    expect(computeRetryDelayMs(5, 0)).toBe(900_000);
    expect(computeRetryDelayMs(6, 0)).toBe(1_800_000);
  });

  it.each([
    [7, 2 * HOUR_MS],
    [8, 4 * HOUR_MS],
    [9, 8 * HOUR_MS],
    [10, 16 * HOUR_MS],
    [11, CAP_MS],
    [99, CAP_MS],
  ])('waits the doubling tail delay after the table at attempt %i', (attempts, expected) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(computeRetryDelayMs(attempts)).toBe(expected);
    expect(computeRetryDelayMs(attempts, 0.2)).toBe(expected);
  });

  it('keeps tail jitter within ±20 % of the 24 h cap', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(computeRetryDelayMs(99)).toBe(Math.floor(CAP_MS * 0.8));
    vi.spyOn(Math, 'random').mockReturnValue(0.999_999);
    expect(computeRetryDelayMs(99)).toBeLessThanOrEqual(CAP_MS * 1.2);
  });

  it('adds deterministic bounded jitter when provided', () => {
    expect(computeRetryDelayMs(1, -0.2)).toBe(8_000);
    expect(computeRetryDelayMs(1, 0.2)).toBe(12_000);
    expect(computeRetryDelayMs(1, 9)).toBe(12_000);
    expect(computeRetryDelayMs(1, -9)).toBe(8_000);
  });

  it('returns ISO next retry timestamps', () => {
    expect(nextRetryIso(new Date('2026-05-11T14:00:00.000Z'), 2, 0)).toBe('2026-05-11T14:00:30.000Z');
  });
});

describe('delivery error summary', () => {
  it('keeps error summaries bounded and useful', () => {
    const err = new Error(`Network error calling Telegram sendMessage ${'x'.repeat(800)}`);
    const summary = summarizeDeliveryError(err);

    expect(summary).toHaveLength(500);
    expect(summary).toMatch(/^Error: Network error calling Telegram sendMessage x+/);
    expect(summarizeDeliveryError({ message: 'plain object failure' })).toBe('plain object failure');
  });

  it('unwraps the undici cause chain so the real network code survives', () => {
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), {
      code: 'ENOTFOUND',
      errno: -3008,
      syscall: 'getaddrinfo',
      hostname: 'api.telegram.org',
    });
    const summary = summarizeDeliveryError(new TypeError('fetch failed', { cause: dns }));

    expect(summary.slice(0, summary.indexOf(':'))).toBe('TypeError');
    expect(summary).toContain('caused by Error: getaddrinfo ENOTFOUND api.telegram.org');
    expect(summary).toContain('code=ENOTFOUND');
    expect(summary).toContain('syscall=getaddrinfo');
    expect(summary).toContain('host=api.telegram.org');
  });

  it('keeps the per-address failures an AggregateError hides in errors[]', () => {
    const refused = (address: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), {
        code: 'ECONNREFUSED',
        address,
        port: 443,
      });
    const aggregate = Object.assign(new AggregateError([refused('192.0.2.22'), refused('203.0.113.4')], 'all failed'), {
      code: 'ECONNREFUSED',
    });
    const summary = summarizeDeliveryError(new TypeError('fetch failed', { cause: aggregate }));

    expect(summary).toContain('+ Error: connect ECONNREFUSED 192.0.2.22:443');
    expect(summary).toContain('host=192.0.2.22:443');
    expect(summary).toContain('+ Error: connect ECONNREFUSED 203.0.113.4:443');
  });

  it('terminates on a self-referential cause chain and stays bounded', () => {
    const looped = new Error('outer') as Error & { cause?: unknown };
    const inner = new Error('inner') as Error & { cause?: unknown };
    looped.cause = inner;
    inner.cause = looped;

    const summary = summarizeDeliveryError(looped);

    expect(summary).toBe('Error: outer; caused by Error: inner');
    expect(summary.length).toBeLessThanOrEqual(500);
  });
});

describe('delayed delivery prefix', () => {
  it.each([
    ['after a retry, with an ISO generated time', 1, '2026-05-11T14:44:53.000Z'],
    ['without retry attempts, with a SQLite generated time', 0, '2026-05-11 14:44:53'],
  ])('prefixes stale user-visible text %s', (_label, attempts, generatedAt) => {
    const content = applyDelayedDeliveryPrefix({
      rawContent: JSON.stringify({ text: 'original reply' }),
      attempts,
      generatedAt,
      now: new Date('2026-05-11T14:50:00.000Z'),
      delayedThresholdMs: 120_000,
      userVisible: true,
    });

    expect(JSON.parse(content).text).toBe(
      '[延迟送达：这条回复生成于 2026-05-11 22:44，因频道投递失败现在补发]\n\noriginal reply',
    );
  });

  it('does not prefix fresh or non-user-visible messages', () => {
    const base = {
      rawContent: JSON.stringify({ text: 'original reply' }),
      generatedAt: '2026-05-11 14:44:53',
      now: new Date('2026-05-11T14:45:20.000Z'),
      delayedThresholdMs: 120_000,
    };

    expect(applyDelayedDeliveryPrefix({ ...base, attempts: 1, userVisible: true })).toBe(base.rawContent);
    expect(
      applyDelayedDeliveryPrefix({
        ...base,
        attempts: 0,
        userVisible: true,
      }),
    ).toBe(base.rawContent);
    expect(
      applyDelayedDeliveryPrefix({
        ...base,
        attempts: 1,
        now: new Date('2026-05-11T14:50:00.000Z'),
        userVisible: false,
      }),
    ).toBe(base.rawContent);
  });

  it.each([
    ['non-text JSON content', JSON.stringify({ card: { title: 'Approval' } }), '2026-05-11 14:44:53'],
    ['invalid JSON content', '{"text": "missing close"', '2026-05-11 14:44:53'],
    ['a JSON array', JSON.stringify([{ text: 'not a message object' }]), '2026-05-11 14:44:53'],
    ['an invalid generated time', JSON.stringify({ text: 'original reply' }), 'not a date'],
  ])('leaves %s unchanged', (_label, rawContent, generatedAt) => {
    expect(
      applyDelayedDeliveryPrefix({
        rawContent,
        attempts: 2,
        generatedAt,
        now: new Date('2026-05-11T14:50:00.000Z'),
        delayedThresholdMs: 120_000,
        userVisible: true,
      }),
    ).toBe(rawContent);
  });

  it('does not mutate caller-owned content inputs', () => {
    const original = { text: 'original reply' };
    const raw = JSON.stringify(original);

    applyDelayedDeliveryPrefix({
      rawContent: raw,
      attempts: 2,
      generatedAt: '2026-05-11 14:44:53',
      now: new Date('2026-05-11T14:50:00.000Z'),
      delayedThresholdMs: 120_000,
      userVisible: true,
    });

    expect(original).toEqual({ text: 'original reply' });
    expect(raw).toBe(JSON.stringify({ text: 'original reply' }));
  });
});
