import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COOLDOWN_AUTH_TRANSIENT_MS,
  COOLDOWN_RATE_LIMITED_DEFAULT_MS,
  COOLDOWN_RATE_LIMITED_MAX_MS,
  CredentialPool,
  logCredentialTransition,
  matchTerminalAuthMarker,
  parseRetryAfterMs,
} from './credential-health.js';
import { log } from '../log.js';

describe('matchTerminalAuthMarker', () => {
  it('matches a known terminal OAuth error reason, case-insensitively', () => {
    expect(matchTerminalAuthMarker('{"error":"invalid_grant"}')).toBe('invalid_grant');
    expect(matchTerminalAuthMarker('{"ERROR":"TOKEN_REVOKED"}')).toBe('token_revoked');
    expect(matchTerminalAuthMarker('Your authentication token has been invalidated (token_invalidated).')).toBe(
      'token_invalidated',
    );
    expect(matchTerminalAuthMarker('OAuth access token has expired. Re-authenticate to continue.')).toBe(
      'oauth access token has expired',
    );
    expect(matchTerminalAuthMarker('OAuth access token has been revoked.')).toBe('oauth access token has been revoked');
  });

  it('does not match generic/transient 401 wording', () => {
    expect(matchTerminalAuthMarker('{"error":{"message":"invalid x-api-key"}}')).toBeNull();
    expect(matchTerminalAuthMarker('Unauthorized')).toBeNull();
    expect(matchTerminalAuthMarker('')).toBeNull();
  });
});

describe('parseRetryAfterMs', () => {
  it('parses delay-seconds', () => {
    expect(parseRetryAfterMs('120')).toBe(120_000);
    expect(parseRetryAfterMs('0')).toBe(0);
  });

  it('parses an HTTP-date in the future', () => {
    const future = new Date(Date.now() + 90_000).toUTCString();
    const ms = parseRetryAfterMs(future);
    expect(ms).not.toBeNull();
    expect(ms).toBeGreaterThan(80_000);
    expect(ms).toBeLessThanOrEqual(90_000);
  });

  it('floors a past HTTP-date at 0 rather than returning negative', () => {
    const past = new Date(Date.now() - 90_000).toUTCString();
    expect(parseRetryAfterMs(past)).toBe(0);
  });

  it('returns null for missing/unparseable input', () => {
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs('not-a-date-or-number')).toBeNull();
  });

  it('takes the first value when the header repeats', () => {
    expect(parseRetryAfterMs(['30', '60'])).toBe(30_000);
  });
});

describe('CredentialPool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('selects the only member of a single-credential pool', () => {
    const pool = new CredentialPool(['A_KEY']);
    expect(pool.selectAvailable()).toBe('A_KEY');
    expect(pool.selectAvailable()).toBe('A_KEY');
  });

  it('round-robins across a multi-credential pool', () => {
    const pool = new CredentialPool(['A_KEY', 'B_KEY', 'C_KEY']);
    expect(pool.selectAvailable()).toBe('A_KEY');
    expect(pool.selectAvailable()).toBe('B_KEY');
    expect(pool.selectAvailable()).toBe('C_KEY');
    expect(pool.selectAvailable()).toBe('A_KEY');
  });

  it('returns null for an empty pool', () => {
    const pool = new CredentialPool([]);
    expect(pool.selectAvailable()).toBeNull();
  });

  it('skips a cooling-down member and rotates to the next healthy one', () => {
    const pool = new CredentialPool(['A_KEY', 'B_KEY']);
    pool.recordFailure('A_KEY', 429);
    expect(pool.selectAvailable()).toBe('B_KEY');
    expect(pool.selectAvailable()).toBe('B_KEY');
  });

  it('returns null when every member is cooling down or quarantined (caller falls to cross-outlet fallback)', () => {
    const pool = new CredentialPool(['A_KEY', 'B_KEY']);
    pool.recordFailure('A_KEY', 429);
    pool.recordFailure('B_KEY', 401, { bodySample: '{"error":"invalid_grant"}' });
    expect(pool.selectAvailable()).toBeNull();
  });

  it('a cooled-down member becomes selectable again once its TTL elapses', () => {
    const pool = new CredentialPool(['A_KEY', 'B_KEY']);
    pool.recordFailure('A_KEY', 429);
    vi.setSystemTime(COOLDOWN_RATE_LIMITED_DEFAULT_MS - 1);
    expect(pool.selectAvailable()).toBe('B_KEY');
    vi.setSystemTime(COOLDOWN_RATE_LIMITED_DEFAULT_MS + 1);
    const picks = new Set([pool.selectAvailable(), pool.selectAvailable()]);
    expect(picks).toEqual(new Set(['A_KEY', 'B_KEY']));
  });

  it('a terminal 401 marker quarantines the credential — never recovers via TTL', () => {
    const pool = new CredentialPool(['A_KEY']);
    pool.recordFailure('A_KEY', 401, { bodySample: '{"error":"invalid_grant"}' });
    expect(pool.selectAvailable()).toBeNull();
    vi.setSystemTime(1e15);
    expect(pool.selectAvailable()).toBeNull();
  });

  it('a plain 401 (no terminal marker) gets the short transient cooldown, not quarantine', () => {
    const pool = new CredentialPool(['A_KEY', 'B_KEY']);
    pool.recordFailure('A_KEY', 401, { bodySample: 'Unauthorized' });
    expect(pool.selectAvailable()).toBe('B_KEY');
    vi.setSystemTime(COOLDOWN_AUTH_TRANSIENT_MS + 1);
    expect(pool.selectAvailable()).toBe('A_KEY');
  });

  it('a 401 with no body sample at all is treated as transient (not terminal)', () => {
    const pool = new CredentialPool(['A_KEY']);
    const transition = pool.recordFailure('A_KEY', 401, {});
    expect(transition?.newStatus).toBe('cooling_down');
  });

  it('quarantine is sticky — a later 429/401 on an already-quarantined credential is a no-op', () => {
    const pool = new CredentialPool(['A_KEY']);
    pool.recordFailure('A_KEY', 401, { bodySample: 'invalid_grant' });
    const transition = pool.recordFailure('A_KEY', 429);
    expect(transition).toBeNull();
    expect(pool.selectAvailable()).toBeNull();
  });

  it('honors a provider Retry-After header for 429 cooldown', () => {
    const pool = new CredentialPool(['A_KEY', 'B_KEY']);
    pool.recordFailure('A_KEY', 429, { retryAfterHeader: '10' });
    vi.setSystemTime(9_000);
    expect(pool.selectAvailable()).toBe('B_KEY');
    vi.setSystemTime(11_000);
    const picks = new Set([pool.selectAvailable(), pool.selectAvailable()]);
    expect(picks).toEqual(new Set(['A_KEY', 'B_KEY']));
  });

  it('caps an absurdly large Retry-After at COOLDOWN_RATE_LIMITED_MAX_MS', () => {
    const pool = new CredentialPool(['A_KEY']);
    pool.recordFailure('A_KEY', 429, { retryAfterHeader: String(1e9) });
    vi.setSystemTime(COOLDOWN_RATE_LIMITED_MAX_MS - 1);
    expect(pool.selectAvailable()).toBeNull();
    vi.setSystemTime(COOLDOWN_RATE_LIMITED_MAX_MS + 1);
    expect(pool.selectAvailable()).toBe('A_KEY');
  });

  it('does not classify statuses other than 401/429', () => {
    const pool = new CredentialPool(['A_KEY']);
    expect(pool.recordFailure('A_KEY', 500)).toBeNull();
    expect(pool.recordFailure('A_KEY', 403)).toBeNull();
    expect(pool.selectAvailable()).toBe('A_KEY');
  });
});

describe('logCredentialTransition', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logs a warn when a credential is quarantined, without leaking the body sample', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    logCredentialTransition('outlet-a', {
      envVar: 'A_KEY',
      previousStatus: 'available',
      newStatus: 'quarantined',
      reason: 'invalid_grant',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [, details] = warnSpy.mock.calls[0];
    expect(details).toEqual({ outletId: 'outlet-a', envVar: 'A_KEY', reason: 'invalid_grant' });
  });

  it('logs a warn when a credential enters cooldown', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    logCredentialTransition('outlet-a', {
      envVar: 'A_KEY',
      previousStatus: 'available',
      newStatus: 'cooling_down',
      reason: 'rate_limited',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('is a no-op for null transitions or same-status transitions', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    logCredentialTransition('outlet-a', null);
    logCredentialTransition('outlet-a', {
      envVar: 'A_KEY',
      previousStatus: 'cooling_down',
      newStatus: 'cooling_down',
      reason: 'rate_limited',
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
