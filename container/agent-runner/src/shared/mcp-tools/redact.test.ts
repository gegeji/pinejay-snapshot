import { describe, expect, it } from 'bun:test';

import { redactArgs } from './redact.js';

describe('redactArgs', () => {
  it('redacts secret-looking keys (case-insensitive)', () => {
    const out = redactArgs({
      token: 'sk-abc',
      Password: 'p',
      API_KEY: 'k',
      Authorization: 'Bearer x',
      Cookie: 'sid=1',
      credential: 'c',
      regular: 'visible',
    });
    expect(out.token).toBe('[redacted]');
    expect(out.Password).toBe('[redacted]');
    expect(out.API_KEY).toBe('[redacted]');
    expect(out.Authorization).toBe('[redacted]');
    expect(out.Cookie).toBe('[redacted]');
    expect(out.credential).toBe('[redacted]');
    expect(out.regular).toBe('visible');
  });

  it('redacts nested secret keys', () => {
    const out = redactArgs({
      config: { headers: { Authorization: 'Bearer x' }, url: 'https://example.com' },
    });
    const cfg = out.config as { headers: { Authorization: string }; url: string };
    expect(cfg.headers.Authorization).toBe('[redacted]');
    expect(cfg.url).toBe('https://example.com');
  });

  it('truncates long string values', () => {
    const longStr = 'x'.repeat(800);
    const out = redactArgs({ payload: longStr });
    expect(typeof out.payload).toBe('string');
    expect((out.payload as string).length).toBeLessThan(longStr.length);
    expect((out.payload as string).endsWith('…[truncated]')).toBe(true);
  });

  it('caps deep recursion', () => {
    const nested: Record<string, unknown> = { l1: { l2: { l3: { l4: { l5: 'deep' } } } } };
    const out = redactArgs(nested);
    const l1 = out.l1 as Record<string, unknown>;
    const l2 = l1.l2 as Record<string, unknown>;
    const l3 = l2.l3 as Record<string, unknown>;
    const l4 = l3.l4 as Record<string, unknown>;
    expect(l4.l5).toBe('[depth-capped]');
  });

  it('wraps oversized output in head-truncation envelope', () => {
    const bigArray = Array(50).fill('x'.repeat(100));
    const out = redactArgs({ chunks: bigArray });
    const serialised = JSON.stringify(out);
    expect(serialised.length).toBeLessThanOrEqual(2000);
  });

  it('passes through primitives unchanged', () => {
    const out = redactArgs({ n: 42, b: true, s: 'short', nil: null });
    expect(out.n).toBe(42);
    expect(out.b).toBe(true);
    expect(out.s).toBe('short');
    expect(out.nil).toBeNull();
  });

  it('redacts a secret-shaped value even under an innocuous key name', () => {
    const out = redactArgs({
      note: 'retry with ghp_abcdefghijklmnopqrstuvwxyz0123456789 after rate limit',
      regular: 'visible',
    });
    expect(out.note).not.toContain('ghp_');
    expect(out.note).toContain('[secret-redacted]');
    expect(out.regular).toBe('visible');
  });

  it('does not weaken key-based redaction — key match still wins even if value is not secret-shaped', () => {
    const out = redactArgs({ token: 'plain-non-secret-value' });
    expect(out.token).toBe('[redacted]');
  });

  it('does not leak a raw key fragment when a provider-prefixed secret straddles the STRING_HEAD truncation boundary', () => {
    const filler = 'a '.repeat(95);
    const secret = 'ghp_X1Y2Z3A4B5C6D7E8F9G0H1I2J3K4L5'; // 36 chars, over the 24-char minimum match length // gitleaks:allow -- Synthetic fixture or example; no live credential.
    const trailer = 'b '.repeat(200);
    const value = `${filler}${secret} ${trailer}`;
    expect(value.length).toBeGreaterThan(500);

    const out = redactArgs({ note: value });
    const result = out.note as string;

    expect(result).not.toContain('ghp_');
    expect(result).not.toContain(secret);
    expect(result).not.toContain('X1Y2Z3A4B5C6D7E8F9G0H1I2J3K4L5');
    expect(result).toContain('[secret');
  });
});
