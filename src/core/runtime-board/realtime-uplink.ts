import { log } from '../../shared/log.js';
import { realtimeHub, type RealtimeHub, type RtEventType, type RtTopic } from './realtime-hub.js';

export const REALTIME_UPLINK_PATH = '/realtime';

export const MAX_UPLINK_FRAMES_PER_SEC = 50;

export interface UplinkIdentity {
  agentGroupId: string;
  sessionId: string;
}

const CONTAINER_UPLINK_TYPES: ReadonlySet<RtEventType> = new Set<RtEventType>([
  'reply-delta',
  'turn-state',
  'runtime-event',
  'subagent-spawn',
  'subagent-end',
  'terminal-chunk',
]);

export type UplinkTopicKind = 'session' | 'terminal';

export interface UplinkFrame {
  topicKind: UplinkTopicKind;
  type: RtEventType;
  payload?: unknown;
  ts?: string;
}

export function parseUplinkFrame(raw: string): UplinkFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;

  const topicKind = obj.topic;
  if (topicKind !== 'session' && topicKind !== 'terminal') return null;

  const type = obj.type;
  if (typeof type !== 'string' || !CONTAINER_UPLINK_TYPES.has(type as RtEventType)) return null;

  const ts = obj.ts;
  if (ts !== undefined && typeof ts !== 'string') return null;

  return {
    topicKind,
    type: type as RtEventType,
    payload: obj.payload,
    ts: typeof ts === 'string' ? ts : undefined,
  };
}

export function routeUplinkFrame(identity: UplinkIdentity, frame: UplinkFrame, hub: RealtimeHub = realtimeHub): void {
  const topic: RtTopic =
    frame.topicKind === 'terminal' ? `terminal:${identity.sessionId}` : `session:${identity.sessionId}`;
  hub.publish({ topic, type: frame.type, payload: frame.payload, ts: frame.ts });
}

export class FrameRateLimiter {
  private windowStart = 0;
  private count = 0;

  constructor(
    private readonly maxPerSec: number = MAX_UPLINK_FRAMES_PER_SEC,
    private readonly now: () => number = Date.now,
  ) {}

  allow(): boolean {
    const t = this.now();
    if (t - this.windowStart >= 1000) {
      this.windowStart = t;
      this.count = 0;
    }
    this.count += 1;
    return this.count <= this.maxPerSec;
  }
}

export interface UplinkSocketLike {
  on(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  close(code?: number, reason?: string): void;
}

function frameText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data.map((d) => Buffer.from(d as Uint8Array))).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return String(data);
}

export function handleUplinkConnection(
  socket: UplinkSocketLike,
  identity: UplinkIdentity,
  hub: RealtimeHub = realtimeHub,
): void {
  const limiter = new FrameRateLimiter();
  socket.on('message', (data) => {
    if (!limiter.allow()) {
      log.warn('realtime uplink frame-rate exceeded; closing socket', {
        sessionId: identity.sessionId,
        agentGroupId: identity.agentGroupId,
        maxPerSec: MAX_UPLINK_FRAMES_PER_SEC,
      });
      socket.close(1008, 'frame-rate-exceeded');
      return;
    }
    const frame = parseUplinkFrame(frameText(data));
    if (!frame) return;
    routeUplinkFrame(identity, frame, hub);
  });
  socket.on('error', (err) => {
    log.warn('realtime uplink socket error', { sessionId: identity.sessionId, err });
  });
}
