import type { ServerResponse } from 'http';

import { log } from '../../shared/log.js';

export type RtTopic = 'board' | `session:${string}` | `terminal:${string}`;

export type RtEventType =
  | 'snapshot-dirty'
  | 'reply-delta'
  | 'turn-state'
  | 'runtime-event'
  | 'subagent-spawn'
  | 'subagent-end'
  | 'terminal-chunk'
  | 'write-op-receipt'
  | `${string}-dirty`;

export interface RtEvent {
  topic: RtTopic;
  seq: number;
  ts: string;
  type: RtEventType;
  payload: unknown;
}

export interface RtPublishInput {
  topic: RtTopic;
  type: RtEventType;
  payload?: unknown;
  ts?: string;
}

export type RtListener = (event: RtEvent) => void;

interface ActiveSseResponse {
  res: ServerResponse;
  unsubscribe: () => void;
}

export class RealtimeHub {
  private readonly listeners = new Map<RtTopic, Set<RtListener>>();
  private readonly activeSseResponses = new Set<ActiveSseResponse>();
  private readonly seqByTopic = new Map<RtTopic, number>();

  subscribe(topic: RtTopic, listener: RtListener): () => void {
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(topic);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(topic);
    };
  }

  hasSubscribers(topic: RtTopic): boolean {
    const set = this.listeners.get(topic);
    return !!set && set.size > 0;
  }

  publish(input: RtPublishInput): void {
    const set = this.listeners.get(input.topic);
    if (!set || set.size === 0) return;

    const seq = (this.seqByTopic.get(input.topic) ?? 0) + 1;
    this.seqByTopic.set(input.topic, seq);

    const event: RtEvent = {
      topic: input.topic,
      seq,
      ts: input.ts ?? new Date().toISOString(),
      type: input.type,
      payload: input.payload ?? null,
    };

    for (const listener of set) {
      try {
        listener(event);
      } catch (err) {
        log.warn('realtime hub listener threw; isolating', { topic: input.topic, type: input.type, err });
      }
    }
  }

  subscribeSse(topic: RtTopic, res: ServerResponse): () => void {
    const unsubscribe = this.subscribe(topic, (event) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch (err) {
        log.warn('realtime SSE write failed; dropping connection', { topic, err });
        this.removeSseResponse(active);
      }
    });
    const active: ActiveSseResponse = { res, unsubscribe };
    this.activeSseResponses.add(active);
    return () => this.removeSseResponse(active);
  }

  closeAllSse(): void {
    for (const active of [...this.activeSseResponses]) {
      this.removeSseResponse(active);
      try {
        active.res.end();
      } catch (err) {
        log.warn('realtime SSE close failed', { err });
      }
    }
  }

  private removeSseResponse(active: ActiveSseResponse): void {
    if (!this.activeSseResponses.delete(active)) return;
    active.unsubscribe();
  }

  subscriberCount(topic: RtTopic): number {
    return this.listeners.get(topic)?.size ?? 0;
  }
}

export const realtimeHub = new RealtimeHub();

export function markSnapshotDirty(hub: RealtimeHub = realtimeHub): void {
  hub.publish({ topic: 'board', type: 'snapshot-dirty', payload: null });
}
