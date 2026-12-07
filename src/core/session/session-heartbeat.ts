import fs from 'fs';

export type HeartbeatSnapshot =
  | { status: 'missing'; validForCurrentIncarnation: false }
  | { status: 'invalid-json'; validForCurrentIncarnation: false; error: string }
  | {
      status: 'stale-incarnation';
      validForCurrentIncarnation: false;
      incarnationId: string | null;
      startedAtMs: number | null;
      lastSeenAtMs: number | null;
    }
  | {
      status: 'ok';
      validForCurrentIncarnation: true;
      incarnationId: string;
      startedAtMs: number;
      lastSeenAtMs: number;
    };

type HeartbeatSidecar = {
  incarnation_id?: unknown;
  started_at?: unknown;
  last_seen_at?: unknown;
};

function isHeartbeatSidecar(value: unknown): value is HeartbeatSidecar {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readHeartbeatSnapshot(filePath: string, currentIncarnationId: string | null): HeartbeatSnapshot {
  if (!fs.existsSync(filePath)) {
    return { status: 'missing', validForCurrentIncarnation: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return {
      status: 'invalid-json',
      validForCurrentIncarnation: false,
      error: errorMessage(error),
    };
  }

  if (!isHeartbeatSidecar(parsed)) {
    return {
      status: 'stale-incarnation',
      validForCurrentIncarnation: false,
      incarnationId: null,
      startedAtMs: null,
      lastSeenAtMs: null,
    };
  }

  const heartbeat = parsed;
  const incarnationId = typeof heartbeat.incarnation_id === 'string' ? heartbeat.incarnation_id : null;
  const startedAtMs = parseIsoTimestamp(heartbeat.started_at);
  const lastSeenAtMs = parseIsoTimestamp(heartbeat.last_seen_at);

  if (
    currentIncarnationId === null ||
    incarnationId !== currentIncarnationId ||
    startedAtMs === null ||
    lastSeenAtMs === null
  ) {
    return {
      status: 'stale-incarnation',
      validForCurrentIncarnation: false,
      incarnationId,
      startedAtMs,
      lastSeenAtMs,
    };
  }

  return {
    status: 'ok',
    validForCurrentIncarnation: true,
    incarnationId,
    startedAtMs,
    lastSeenAtMs,
  };
}
