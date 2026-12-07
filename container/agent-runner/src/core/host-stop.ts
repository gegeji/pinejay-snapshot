import fs from 'fs';
import path from 'path';

import { getOutboundDb } from './db/connection.js';
import { getRuntimeContext } from './runtime-context.js';

export const HOST_STOP_REQUEST_FILE = '.host-stop-after-turn.json';
export const HOST_STOP_ACK_KEY = 'host_stop_after_turn_ack';

interface HostStopRequest {
  schemaVersion: 1;
  sessionId: string;
  incarnationId: string;
  requestedAt: string;
}

export function acknowledgeHostStopIfRequested(sessionRoot: string): boolean {
  let request: HostStopRequest;
  try {
    request = JSON.parse(fs.readFileSync(path.join(sessionRoot, HOST_STOP_REQUEST_FILE), 'utf8')) as HostStopRequest;
  } catch {
    return false;
  }

  const runtime = getRuntimeContext();
  if (
    request.schemaVersion !== 1 ||
    request.sessionId !== runtime.sessionId ||
    request.incarnationId !== runtime.incarnationId
  ) {
    return false;
  }

  const acknowledgedAt = new Date().toISOString();
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(
      HOST_STOP_ACK_KEY,
      JSON.stringify({
        schemaVersion: 1,
        sessionId: runtime.sessionId,
        incarnationId: runtime.incarnationId,
        requestedAt: request.requestedAt,
        acknowledgedAt,
      }),
      acknowledgedAt,
    );
  return true;
}
