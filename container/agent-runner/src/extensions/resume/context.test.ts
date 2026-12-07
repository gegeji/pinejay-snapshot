import { beforeEach, describe, expect, test } from 'bun:test';

import { initTestSessionDb } from '../../core/db/connection.js';
import {
  getContinuation,
  listSavedContinuations,
  rememberContinuationForResume,
  setContinuation,
} from '../../core/db/session-state.js';
import { runResumeContextCommand } from './context.js';

beforeEach(() => {
  initTestSessionDb();
});

describe('/resume context switching', () => {
  test('lists inactive contexts without changing the active pointer', () => {
    setContinuation('codex', 'current-thread');
    rememberContinuationForResume('codex', 'older-thread', '2026-07-25T00:00:00.000Z');

    const result = runResumeContextCommand('codex', 'current-thread', null);

    expect(result.continuation).toBe('current-thread');
    expect(getContinuation('codex')).toBe('current-thread');
    expect(result.text).toContain('Saved contexts for codex:');
    expect(result.text).toContain('1. older-thread');
  });

  test('switches by list number and preserves the outgoing pointer', () => {
    setContinuation('codex', 'context-b');
    rememberContinuationForResume('codex', 'context-a', '2026-07-25T00:00:00.000Z');

    const toA = runResumeContextCommand('codex', 'context-b', '1');

    expect(toA.continuation).toBe('context-a');
    expect(getContinuation('codex')).toBe('context-a');
    expect(
      listSavedContinuations('codex')
        .map((item) => item.id)
        .sort(),
    ).toEqual(['context-a', 'context-b']);

    const backToB = runResumeContextCommand('codex', 'context-a', 'context-b');
    expect(backToB.continuation).toBe('context-b');
    expect(getContinuation('codex')).toBe('context-b');
    expect(
      listSavedContinuations('codex')
        .map((item) => item.id)
        .sort(),
    ).toEqual(['context-a', 'context-b']);
  });

  test('supports a unique displayed ID prefix', () => {
    rememberContinuationForResume('claude', '123456789abc-rest-of-id', '2026-07-25T00:00:00.000Z');

    const result = runResumeContextCommand('claude', undefined, '123456789abc');

    expect(result.continuation).toBe('123456789abc-rest-of-id');
    expect(getContinuation('claude')).toBe('123456789abc-rest-of-id');
  });

  test('prefers an exact opaque numeric ID over list-number syntax', () => {
    rememberContinuationForResume('codex', 'other-context', '2026-07-26T00:00:00.000Z');
    rememberContinuationForResume('codex', '1', '2026-07-25T00:00:00.000Z');

    const result = runResumeContextCommand('codex', undefined, '1');

    expect(result.continuation).toBe('1');
    expect(getContinuation('codex')).toBe('1');
  });

  test('does not change the pointer for missing or ambiguous selectors', () => {
    setContinuation('claude', 'current');
    rememberContinuationForResume('claude', 'shared-prefix-a', '2026-07-25T00:00:00.000Z');
    rememberContinuationForResume('claude', 'shared-prefix-b', '2026-07-24T00:00:00.000Z');

    expect(runResumeContextCommand('claude', 'current', '99').text).toContain('not found');
    expect(runResumeContextCommand('claude', 'current', 'shared-prefix').text).toContain('ambiguous');
    expect(getContinuation('claude')).toBe('current');
  });
});
