import { describe, expect, it } from 'vitest';

import {
  EFFECTS_TABLE,
  EFFECTS_TABLE_DDL,
  effectIntentId,
  isOpenEffect,
  messageRequestId,
  recurringOccurrenceId,
  taskDedupeKey,
} from './effects.js';

describe('effect intents', () => {
  it('gives the same step of the same turn one id', () => {
    const parts = { source: 'tool', name: 'send_file', turnId: 't1', messageId: null, ordinal: 2 } as const;
    expect(effectIntentId(parts)).toBe(effectIntentId({ ...parts }));
    expect(effectIntentId(parts)).not.toBe(effectIntentId({ ...parts, ordinal: 3 }));
    expect(() => effectIntentId({ ...parts, ordinal: -1 })).toThrow('non-negative');
  });

  it('acts only on intents without a recorded end', () => {
    expect(isOpenEffect({ status: 'started' })).toBe(true);
    for (const status of ['finished', 'failed', 'outcome_unknown', 'parked'] as const) {
      expect(isOpenEffect({ status })).toBe(false);
    }
  });

  it('names the table its DDL creates', () => {
    expect(EFFECTS_TABLE_DDL).toContain(`CREATE TABLE IF NOT EXISTS ${EFFECTS_TABLE} (`);
  });
});

describe('dedupe keys', () => {
  it('derives one occurrence id per series and due instant, whatever the time notation', () => {
    expect(recurringOccurrenceId('s1', '2026-10-30T01:00:00Z')).toBe(
      recurringOccurrenceId('s1', '2026-10-30T09:00:00+08:00'),
    );
    expect(recurringOccurrenceId('s1', '2026-10-30T01:00:00Z')).not.toBe(
      recurringOccurrenceId('s1', '2026-10-31T01:00:00Z'),
    );
    expect(() => recurringOccurrenceId('s1', 'tomorrow')).toThrow('not a date');
    expect(() => recurringOccurrenceId('', '2026-10-30T01:00:00Z')).toThrow();
  });

  it('refuses empty task and message keys', () => {
    expect(taskDedupeKey('t')).toBe('t');
    expect(messageRequestId('m')).toBe('m');
    expect(() => taskDedupeKey('')).toThrow();
    expect(() => messageRequestId('')).toThrow();
  });
});
