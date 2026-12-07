import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../db/connection.js';
import {
  MAX_DEGRADED_PER_HOUR,
  recordUpstreamResult,
  resetUpstreamHealth,
  type UpstreamResult,
} from './upstream-health.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  resetUpstreamHealth();
});
afterEach(() => closeDb());

const events = () =>
  (
    getDb()
      .prepare("SELECT kind, detail_json FROM runtime_events WHERE kind LIKE 'observability.upstream-%' ORDER BY rowid")
      .all() as Array<{ kind: string; detail_json: string }>
  ).map((e) => ({ kind: e.kind, detail: JSON.parse(e.detail_json) as Record<string, unknown> }));

function call(source: string, failed: boolean, now: string): void {
  const result: UpstreamResult = {
    source,
    host: 'api.example.test',
    failureClass: failed ? 'http-5xx' : null,
    status: failed ? 503 : 200,
    error: failed ? 'HTTP 503' : '',
    now,
  };
  recordUpstreamResult(result);
}

const at = (minute: number, hour = 10) =>
  `2030-01-01T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

function flap(source: string, cycles: number, hour = 10): void {
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    for (let i = 0; i < 3; i += 1) call(source, true, at(cycle * 4 + i, hour));
    call(source, false, at(cycle * 4 + 3, hour));
  }
}

describe('upstream event budget for a flapping source', () => {
  it('writes at most the budget of degradations and as many recoveries in one hour', () => {
    flap('flappy', 12);
    const written = events();
    expect(written.filter((e) => e.kind === 'observability.upstream-degraded')).toHaveLength(MAX_DEGRADED_PER_HOUR);
    expect(written.filter((e) => e.kind === 'observability.upstream-recovered')).toHaveLength(MAX_DEGRADED_PER_HOUR);
    expect(written.length).toBeLessThanOrEqual(2 * MAX_DEGRADED_PER_HOUR);
  });

  it('writes a new degradation when a source fails again after recovering in the same hour', () => {
    for (let i = 0; i < 3; i += 1) call('again', true, at(i));
    call('again', false, at(3));
    for (let i = 0; i < 3; i += 1) call('again', true, at(4 + i));
    expect(events().map((e) => e.kind)).toEqual([
      'observability.upstream-degraded',
      'observability.upstream-recovered',
      'observability.upstream-degraded',
    ]);
  });

  it('counts what the budget held back and reports it on the next written degradation', () => {
    flap('counted', 6);
    expect(events().filter((e) => e.kind === 'observability.upstream-degraded')).toHaveLength(MAX_DEGRADED_PER_HOUR);
    flap('counted', 1, 11);
    const degraded = events().filter((e) => e.kind === 'observability.upstream-degraded');
    expect(degraded).toHaveLength(MAX_DEGRADED_PER_HOUR + 1);
    expect(degraded[MAX_DEGRADED_PER_HOUR].detail.suppressedEarlier).toBe(6 - MAX_DEGRADED_PER_HOUR);
  });

  it('keeps the budget per source', () => {
    flap('one', 8);
    flap('two', 1);
    expect(
      events().filter((e) => e.kind === 'observability.upstream-degraded' && e.detail.source === 'two'),
    ).toHaveLength(1);
  });

  it('still writes one degradation per hour for an outage that never recovers', () => {
    for (let i = 0; i < 20; i += 1) call('down', true, at(i));
    expect(events()).toHaveLength(1);
    for (let i = 0; i < 3; i += 1) call('down', true, at(i, 11));
    expect(events()).toHaveLength(2);
  });
});
