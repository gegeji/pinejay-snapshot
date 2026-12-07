import { describe, it, expect } from 'bun:test';

import { parseZonedToUtc } from './timezone.js';

describe('parseZonedToUtc', () => {
  it('passes strings with Z suffix through unchanged', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00Z', 'America/New_York');
    expect(d.toISOString()).toBe('2026-01-15T09:00:00.000Z');
  });

  it('passes strings with numeric offset through unchanged', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00+02:00', 'America/New_York');
    expect(d.toISOString()).toBe('2026-01-15T07:00:00.000Z');
  });

  it('interprets naive ISO as wall-clock in the given timezone', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00', 'America/New_York');
    expect(d.toISOString()).toBe('2026-01-15T14:00:00.000Z');
  });

  it('handles a different positive-offset zone', () => {
    const d = parseZonedToUtc('2026-06-15T09:00:00', 'Asia/Tokyo');
    expect(d.toISOString()).toBe('2026-06-15T00:00:00.000Z');
  });

  it('uses the offset in force at the wall-clock time around the spring-forward change', () => {
    expect(parseZonedToUtc('2026-03-08T01:30:00', 'America/New_York').toISOString()).toBe('2026-03-08T06:30:00.000Z');
    expect(parseZonedToUtc('2026-03-08T03:30:00', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(parseZonedToUtc('2026-03-08T04:30:00', 'America/New_York').toISOString()).toBe('2026-03-08T08:30:00.000Z');
  });

  it('uses the offset in force at the wall-clock time around the fall-back change', () => {
    expect(parseZonedToUtc('2026-11-01T00:30:00', 'America/New_York').toISOString()).toBe('2026-11-01T04:30:00.000Z');
    expect(parseZonedToUtc('2026-11-01T02:30:00', 'America/New_York').toISOString()).toBe('2026-11-01T07:30:00.000Z');
    expect(parseZonedToUtc('2026-11-01T03:30:00', 'America/New_York').toISOString()).toBe('2026-11-01T08:30:00.000Z');
  });

  it('handles the change in a zone ahead of UTC', () => {
    expect(parseZonedToUtc('2026-03-29T01:30:00', 'Europe/Berlin').toISOString()).toBe('2026-03-29T00:30:00.000Z');
    expect(parseZonedToUtc('2026-03-29T03:30:00', 'Europe/Berlin').toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(parseZonedToUtc('2026-10-25T03:30:00', 'Europe/Berlin').toISOString()).toBe('2026-10-25T02:30:00.000Z');
  });

  it('moves a wall-clock time skipped by the spring change forward by the gap, in both hemispheres', () => {
    expect(parseZonedToUtc('2026-03-08T02:30:00', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(parseZonedToUtc('2026-03-08T02:00:00', 'America/New_York').toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(parseZonedToUtc('2026-03-29T02:30:00', 'Europe/Berlin').toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(parseZonedToUtc('2026-10-04T02:30:00', 'Australia/Sydney').toISOString()).toBe('2026-10-03T16:30:00.000Z');
  });

  it('takes the first of the two instants for a wall-clock time repeated by the autumn change', () => {
    expect(parseZonedToUtc('2026-11-01T01:30:00', 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(parseZonedToUtc('2026-10-25T02:30:00', 'Europe/Berlin').toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(parseZonedToUtc('2026-04-05T02:30:00', 'Australia/Sydney').toISOString()).toBe('2026-04-04T15:30:00.000Z');
  });

  it('keeps milliseconds of the input', () => {
    expect(parseZonedToUtc('2026-01-15T09:00:00.250', 'America/New_York').toISOString()).toBe(
      '2026-01-15T14:00:00.250Z',
    );
  });

  it('treats invalid timezone as UTC', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00', 'NotATimezone');
    expect(d.toISOString()).toBe('2026-01-15T09:00:00.000Z');
  });
});
