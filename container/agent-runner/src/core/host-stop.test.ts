import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from './db/connection.js';
import { HOST_STOP_ACK_KEY, HOST_STOP_REQUEST_FILE, acknowledgeHostStopIfRequested } from './host-stop.js';
import { clearTestRuntimeContext, initTestRuntimeContext } from './runtime-context.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-host-stop-'));
  initTestSessionDb();
  initTestRuntimeContext({ sessionId: 'session-1', incarnationId: 'inc-current' });
});

afterEach(() => {
  closeSessionDb();
  clearTestRuntimeContext();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeRequest(incarnationId: string): void {
  fs.writeFileSync(
    path.join(dir, HOST_STOP_REQUEST_FILE),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: 'session-1',
      incarnationId,
      requestedAt: '2026-08-07T00:00:00.000Z',
    }),
  );
}

describe('host stop after current turn', () => {
  it('acknowledges an exact-incarnation request through session_state', () => {
    writeRequest('inc-current');

    expect(acknowledgeHostStopIfRequested(dir)).toBe(true);
    const row = getOutboundDb().prepare('SELECT value FROM session_state WHERE key = ?').get(HOST_STOP_ACK_KEY) as {
      value: string;
    };
    expect(JSON.parse(row.value)).toMatchObject({ sessionId: 'session-1', incarnationId: 'inc-current' });
  });

  it('ignores a marker left by an older container incarnation', () => {
    writeRequest('inc-old');

    expect(acknowledgeHostStopIfRequested(dir)).toBe(false);
    expect(getOutboundDb().prepare('SELECT 1 FROM session_state WHERE key = ?').get(HOST_STOP_ACK_KEY)).toBeNull();
  });
});
