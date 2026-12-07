import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { writeHeartbeatFile } from './heartbeat.js';

describe('writeHeartbeatFile', () => {
  const created: string[] = [];

  afterEach(() => {
    for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes heartbeat JSON atomically with incarnation id', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-hb-'));
    created.push(dir);
    const file = path.join(dir, '.heartbeat');

    writeHeartbeatFile(file, {
      incarnationId: 'inc-1',
      startedAt: '2026-05-03T12:00:00.000Z',
      now: new Date('2026-05-03T12:00:05.000Z'),
    });

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      incarnation_id: 'inc-1',
      started_at: '2026-05-03T12:00:00.000Z',
      last_seen_at: '2026-05-03T12:00:05.000Z',
    });
  });
});
