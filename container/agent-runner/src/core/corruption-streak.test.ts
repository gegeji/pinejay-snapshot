import { describe, it, expect } from 'bun:test';

import { isCorruptionError, _testOnly_nextCorruptionStreak } from './corruption-streak.js';

describe('nextCorruptionStreak', () => {
  it('counts consecutive failing ticks and forgives a tick that completed', () => {
    expect(_testOnly_nextCorruptionStreak(7, { kind: 'tick-completed' })).toBe(0);
    expect(_testOnly_nextCorruptionStreak(0, { kind: 'tick-threw', message: 'database disk image is malformed' })).toBe(
      1,
    );
    expect(_testOnly_nextCorruptionStreak(4, { kind: 'tick-threw', message: 'SQLITE_CORRUPT: bad page' })).toBe(5);
    expect(_testOnly_nextCorruptionStreak(4, { kind: 'tick-threw', message: 'disk I/O error' })).toBe(0);
  });
});

describe('isCorruptionError', () => {
  it('matches the cross-mount torn-read symptom (Docker Desktop macOS / Apple Container)', () => {
    expect(isCorruptionError('database disk image is malformed')).toBe(true);
  });

  it('matches wrapped SQLite corruption codes', () => {
    expect(isCorruptionError('SqliteError: SQLITE_CORRUPT_VTAB: ...')).toBe(true);
    expect(isCorruptionError('file is not a database')).toBe(true);
  });

  it('returns false for unrelated errors', () => {
    expect(isCorruptionError('database is locked')).toBe(false);
    expect(isCorruptionError('no such table: messages_in')).toBe(false);
    expect(isCorruptionError('')).toBe(false);
  });
});
