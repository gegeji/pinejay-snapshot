import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { readHeartbeatSnapshot } from './session-heartbeat.js';

function tempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-hb-'));
  const file = path.join(dir, '.heartbeat');
  fs.writeFileSync(file, content);
  return file;
}

describe('readHeartbeatSnapshot', () => {
  it('returns missing when heartbeat file does not exist', () => {
    const file = path.join(os.tmpdir(), `missing-${Date.now()}`);
    expect(readHeartbeatSnapshot(file, 'inc-current')).toEqual({
      status: 'missing',
      validForCurrentIncarnation: false,
    });
  });

  it('marks stale incarnation as invalid for current container', () => {
    const file = tempFile(
      JSON.stringify({
        incarnation_id: 'inc-old',
        started_at: '2026-05-03T08:00:00.000Z',
        last_seen_at: '2026-05-03T08:01:00.000Z',
      }),
    );

    expect(readHeartbeatSnapshot(file, 'inc-current')).toMatchObject({
      status: 'stale-incarnation',
      validForCurrentIncarnation: false,
      incarnationId: 'inc-old',
    });
  });

  it('accepts current incarnation heartbeat', () => {
    const file = tempFile(
      JSON.stringify({
        incarnation_id: 'inc-current',
        started_at: '2026-05-03T12:00:00.000Z',
        last_seen_at: '2026-05-03T12:00:05.000Z',
      }),
    );

    expect(readHeartbeatSnapshot(file, 'inc-current')).toEqual({
      status: 'ok',
      validForCurrentIncarnation: true,
      incarnationId: 'inc-current',
      startedAtMs: Date.parse('2026-05-03T12:00:00.000Z'),
      lastSeenAtMs: Date.parse('2026-05-03T12:00:05.000Z'),
    });
  });

  it('treats corrupt heartbeat as invalid, not stale-dead', () => {
    const file = tempFile('{bad json');
    expect(readHeartbeatSnapshot(file, 'inc-current')).toMatchObject({
      status: 'invalid-json',
      validForCurrentIncarnation: false,
    });
  });

  it('treats non-object JSON as stale non-current evidence', () => {
    const file = tempFile('null');
    expect(readHeartbeatSnapshot(file, 'inc-current')).toEqual({
      status: 'stale-incarnation',
      validForCurrentIncarnation: false,
      incarnationId: null,
      startedAtMs: null,
      lastSeenAtMs: null,
    });
  });
});
