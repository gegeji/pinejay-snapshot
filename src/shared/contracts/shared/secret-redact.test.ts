import { describe, expect, it } from 'vitest';

import { redactValue } from './secret-redact.js';

describe('redactValue — provider key prefixes', () => {
  it('redacts an Anthropic key embedded under an innocuous field name', () => {
    const out = redactValue({
      note: 'using sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ for this call',
    });
    expect((out as Record<string, string>).note).not.toContain('sk-ant-');
    expect((out as Record<string, string>).note).toContain('[secret-redacted]');
  });

  it('redacts an OpenAI-shaped key', () => {
    const s = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';
    expect(redactValue(s)).toBe('[secret-redacted]');
  });

  it('redacts GitHub personal access tokens and fine-grained PATs', () => {
    expect(redactValue('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe('[secret-redacted]');
    expect(redactValue('github_pat_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF')).toBe('[secret-redacted]');
  });

  it('redacts AWS access key IDs', () => {
    expect(redactValue('AKIAABCDEFGHIJKLMNOP')).toBe('[secret-redacted]'); // gitleaks:allow -- Synthetic fixture or example; no live credential.
    expect(redactValue('ASIAABCDEFGHIJKLMNOP')).toBe('[secret-redacted]'); // gitleaks:allow -- Synthetic fixture or example; no live credential.
  });

  it('redacts Slack tokens', () => {
    expect(redactValue('xoxb-1234567890-abcdefghijklmnop')).toBe('[secret-redacted]');
  });

  it('redacts Google API keys', () => {
    expect(redactValue('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz012345')).toBe('[secret-redacted]');
  });
});

describe('redactValue — high-entropy fallback', () => {
  it('redacts a long random-looking base62 token even without a known prefix', () => {
    const randomLooking = 'Q7v2XzP9mK4wLd8sTn3eRb6gYh1aFj5cVu0iOp';
    expect(redactValue(randomLooking)).toBe('[secret-redacted]');
  });

  it('does not flag git SHAs / content hashes (pure hex)', () => {
    const sha = 'afb516df8c2e4b1a9d0f3c7e6b5a4d3c2b1a0f9e';
    expect(redactValue(sha)).toBe(sha);
  });

  it('does not flag UUIDs (hex + hyphens)', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    expect(redactValue(uuid)).toBe(uuid);
  });

  it('does not flag long lowercase-only prose runs', () => {
    const prose = 'thisisaveryveryverylongsentencewithnospacesatallbutnodigitsoruppercase';
    expect(redactValue(prose)).toBe(prose);
  });

  it('leaves short, ordinary strings untouched', () => {
    expect(redactValue('hello world')).toBe('hello world');
    expect(redactValue('https://example.com')).toBe('https://example.com');
  });
});

describe('redactValue — recursion, structure, and safety limits', () => {
  it('recurses through nested objects and arrays', () => {
    const out = redactValue({
      a: 'plain',
      b: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'still-plain'],
      c: { d: { token_value: 'AKIAABCDEFGHIJKLMNOP' } }, // gitleaks:allow -- Synthetic fixture or example; no live credential.
    }) as Record<string, unknown>;
    expect(out.a).toBe('plain');
    expect((out.b as string[])[0]).toBe('[secret-redacted]');
    expect((out.b as string[])[1]).toBe('still-plain');
    expect(((out.c as Record<string, unknown>).d as Record<string, unknown>).token_value).toBe('[secret-redacted]');
  });

  it('caps recursion depth instead of overflowing the stack', () => {
    let nested: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 20; i++) nested = { child: nested };
    expect(() => redactValue(nested)).not.toThrow();
  });

  it('handles a self-referential object without looping forever', () => {
    const cyclic: Record<string, unknown> = { name: 'cyclic' };
    cyclic.self = cyclic;
    expect(() => redactValue(cyclic)).not.toThrow();
  });

  it('passes through primitives unchanged', () => {
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBe(null);
    expect(redactValue(undefined)).toBe(undefined);
  });

  it('truncates rather than fully scanning pathologically long strings', () => {
    const huge = 'a'.repeat(60_000) + 'AKIAABCDEFGHIJKLMNOP'; // gitleaks:allow -- Synthetic fixture or example; no live credential.
    const out = redactValue(huge) as string;
    expect(out).toContain('scan-truncated');
    expect(out).not.toContain('AKIAABCDEFGHIJKLMNOP'); // gitleaks:allow -- Synthetic fixture or example; no live credential.
  });

  it('runs in linear time on adversarial repeated-character input (ReDoS sanity)', () => {
    const adversarial = 'A'.repeat(45_000) + '!';
    const start = performance.now();
    redactValue(adversarial);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
