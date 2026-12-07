import { beforeEach, describe, expect, test } from 'bun:test';

import { getOutboundDb, initTestSessionDb } from './connection.js';
import {
  clearContinuation,
  getContinuation,
  listSavedContinuations,
  listTranscriptHistory,
  migrateLegacyContinuation,
  rememberContinuationForResume,
  setContinuation,
} from './session-state.js';

beforeEach(() => {
  initTestSessionDb();
});

function seedLegacy(value: string): void {
  getOutboundDb()
    .prepare('INSERT INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run('sdk_session_id', value, new Date().toISOString());
}

describe('session-state — per-provider continuations', () => {
  test('set/get round-trip, case-insensitive provider key', () => {
    setContinuation('claude', 'claude-conv-1');
    expect(getContinuation('claude')).toBe('claude-conv-1');
    expect(getContinuation('Claude')).toBe('claude-conv-1');
    expect(getContinuation('CLAUDE')).toBe('claude-conv-1');
  });

  test('providers are isolated — switching reads the right slot', () => {
    setContinuation('claude', 'claude-conv-1');
    setContinuation('codex', 'codex-thread-xyz');

    expect(getContinuation('claude')).toBe('claude-conv-1');
    expect(getContinuation('codex')).toBe('codex-thread-xyz');
  });

  test('clearContinuation only affects the specified provider', () => {
    setContinuation('claude', 'keep-me');
    setContinuation('codex', 'drop-me');

    clearContinuation('codex');

    expect(getContinuation('claude')).toBe('keep-me');
    expect(getContinuation('codex')).toBeUndefined();
  });

  test('unknown provider returns undefined', () => {
    expect(getContinuation('never-used')).toBeUndefined();
  });
});

describe('session-state — legacy migration', () => {
  test('adopts legacy value into current provider when current is empty', () => {
    seedLegacy('old-session-id');

    const adopted = migrateLegacyContinuation('claude');

    expect(adopted).toBe('old-session-id');
    expect(getContinuation('claude')).toBe('old-session-id');
  });

  test('always deletes legacy row regardless of migration outcome', () => {
    seedLegacy('old-session-id');
    setContinuation('claude', 'existing');

    migrateLegacyContinuation('claude');

    const resultAfterSecondCall = migrateLegacyContinuation('codex');
    expect(resultAfterSecondCall).toBeUndefined();
  });

  test('prefers existing current-provider slot over legacy', () => {
    seedLegacy('legacy-value');
    setContinuation('claude', 'claude-value');

    const result = migrateLegacyContinuation('claude');

    expect(result).toBe('claude-value');
    expect(getContinuation('claude')).toBe('claude-value');
  });

  test('no legacy row — returns current provider value (possibly undefined)', () => {
    expect(migrateLegacyContinuation('claude')).toBeUndefined();

    setContinuation('codex', 'codex-value');
    expect(migrateLegacyContinuation('codex')).toBe('codex-value');
  });

  test('records an existing continuation in the transcript history', () => {
    getOutboundDb()
      .prepare('INSERT INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
      .run('continuation:claude', 'before-history', new Date().toISOString());

    expect(migrateLegacyContinuation('claude')).toBe('before-history');
    clearContinuation('claude');

    expect(listTranscriptHistory('claude')).toEqual(['before-history']);
  });

  test('migration is idempotent on a second call (legacy already gone)', () => {
    seedLegacy('once');

    const first = migrateLegacyContinuation('claude');
    expect(first).toBe('once');

    const second = migrateLegacyContinuation('claude');
    expect(second).toBe('once');
  });
});

describe('session-state — resumable continuation index', () => {
  test('lists only the requested provider, newest switch first', () => {
    rememberContinuationForResume('claude', 'claude-old', '2026-07-24T00:00:00.000Z');
    rememberContinuationForResume('codex', 'codex-only', '2026-07-26T00:00:00.000Z');
    rememberContinuationForResume('Claude', 'claude-new', '2026-07-25T00:00:00.000Z');

    expect(listSavedContinuations('CLAUDE')).toEqual([
      { id: 'claude-new', savedAt: '2026-07-25T00:00:00.000Z' },
      { id: 'claude-old', savedAt: '2026-07-24T00:00:00.000Z' },
    ]);
    expect(listSavedContinuations('codex')).toEqual([{ id: 'codex-only', savedAt: '2026-07-26T00:00:00.000Z' }]);
  });

  test('re-saving a pointer updates metadata without duplicating it', () => {
    rememberContinuationForResume('codex', 'thread-1', '2026-07-24T00:00:00.000Z');
    rememberContinuationForResume('codex', 'thread-1', '2026-07-26T00:00:00.000Z');

    expect(listSavedContinuations('codex')).toEqual([{ id: 'thread-1', savedAt: '2026-07-26T00:00:00.000Z' }]);
  });

  test('clearing the active pointer does not remove resumable pointers', () => {
    setContinuation('claude', 'active');
    rememberContinuationForResume('claude', 'saved', '2026-07-26T00:00:00.000Z');

    clearContinuation('claude');

    expect(getContinuation('claude')).toBeUndefined();
    expect(listSavedContinuations('claude')).toEqual([{ id: 'saved', savedAt: '2026-07-26T00:00:00.000Z' }]);
  });
});

describe('session-state — transcript history', () => {
  test('every continuation the session adopts is remembered, oldest first', () => {
    setContinuation('claude', 'claude-conv-1');
    setContinuation('claude', 'claude-conv-2');
    setContinuation('claude', 'claude-conv-1');
    setContinuation('codex', 'codex-thread-1');
    expect(listTranscriptHistory('claude')).toEqual(['claude-conv-1', 'claude-conv-2']);
    expect(listTranscriptHistory('codex')).toEqual(['codex-thread-1']);
  });

  test('clearing the continuation keeps the history', () => {
    setContinuation('claude', 'rotated-away');
    clearContinuation('claude');
    expect(getContinuation('claude')).toBeUndefined();
    expect(listTranscriptHistory('claude')).toEqual(['rotated-away']);
  });

  test('an adopted legacy continuation is remembered too', () => {
    seedLegacy('legacy-conv');
    expect(migrateLegacyContinuation('claude')).toBe('legacy-conv');
    expect(listTranscriptHistory('claude')).toEqual(['legacy-conv']);
  });
});
