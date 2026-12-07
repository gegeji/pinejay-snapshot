import { describe, expect, it, vi } from 'vitest';

import { matchRuntimeBoardStreamTopic, handleRuntimeBoardStreamRoute } from './realtime-routes.js';
import { RealtimeHub } from './realtime-hub.js';

describe('matchRuntimeBoardStreamTopic', () => {
  it('maps the global stream path to the board topic', () => {
    expect(matchRuntimeBoardStreamTopic('/api/runtime-board/stream')).toBe('board');
  });

  it('maps a session stream path to its session topic, decoding the id', () => {
    expect(matchRuntimeBoardStreamTopic('/api/runtime-board/sessions/abc/stream')).toBe('session:abc');
    expect(matchRuntimeBoardStreamTopic('/api/runtime-board/sessions/a%2Fb/stream')).toBe('session:a/b');
  });

  it('returns null for non-stream runtime-board paths (no collision with the JSON matcher)', () => {
    expect(matchRuntimeBoardStreamTopic('/api/runtime-board/snapshot')).toBeNull();
    expect(matchRuntimeBoardStreamTopic('/api/runtime-board/sessions/abc')).toBeNull();
    expect(matchRuntimeBoardStreamTopic('/api/runtime-board/sessions/abc/transcript')).toBeNull();
    expect(matchRuntimeBoardStreamTopic('/api/chronicle/conversations/abc/stream')).toBeNull();
  });
});

class FakeRes {
  head: { status: number; headers: Record<string, string> } | null = null;
  frames: string[] = [];
  private closeCb: (() => void) | null = null;
  writeHead(status: number, headers: Record<string, string>): this {
    this.head = { status, headers };
    return this;
  }
  write(chunk: string): boolean {
    this.frames.push(chunk);
    return true;
  }
  on(event: string, cb: () => void): this {
    if (event === 'close') this.closeCb = cb;
    return this;
  }
  fireClose(): void {
    this.closeCb?.();
  }
}

describe('handleRuntimeBoardStreamRoute', () => {
  it('writes event-stream headers + preamble, subscribes, and unsubscribes on close', () => {
    const hub = new RealtimeHub();
    const res = new FakeRes();
    handleRuntimeBoardStreamRoute('board', res as unknown as import('http').ServerResponse, hub);

    expect(res.head?.status).toBe(200);
    expect(res.head?.headers['content-type']).toBe('text/event-stream');
    expect(res.head?.headers['cache-control']).toBe('no-cache');
    expect(res.frames[0]).toBe(': connected\n\n');
    expect(hub.subscriberCount('board')).toBe(1);

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(res.frames.some((f) => f.startsWith('data: ') && f.includes('snapshot-dirty'))).toBe(true);

    res.fireClose();
    expect(hub.subscriberCount('board')).toBe(0);
  });

  it('binds a session path to its own topic, isolated from board', () => {
    const hub = new RealtimeHub();
    const res = new FakeRes();
    vi.spyOn(hub, 'subscribeSse');
    handleRuntimeBoardStreamRoute('session:s1', res as unknown as import('http').ServerResponse, hub);

    expect(hub.subscriberCount('session:s1')).toBe(1);
    expect(hub.subscriberCount('board')).toBe(0);
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(res.frames.filter((f) => f.startsWith('data: '))).toHaveLength(0);
  });
});
