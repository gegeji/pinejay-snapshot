import type { ServerResponse } from 'http';

import { log } from '../../../shared/log.js';

export type SseMessage =
  { role: 'assistant'; content: string } | { event: 'check-view' } | { event: 'check-assistant'; state: string };

export class ChronicleSseHub {
  private readonly byThread = new Map<string, Set<ServerResponse>>();

  register(threadId: string, res: ServerResponse): void {
    let set = this.byThread.get(threadId);
    if (!set) {
      set = new Set();
      this.byThread.set(threadId, set);
    }
    set.add(res);
  }

  remove(threadId: string, res: ServerResponse): void {
    const set = this.byThread.get(threadId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) this.byThread.delete(threadId);
  }

  broadcast(threadId: string, message: SseMessage): void {
    const set = this.byThread.get(threadId);
    if (!set || set.size === 0) return;
    const frame = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch (err) {
        log.warn('chronicle SSE write failed; dropping connection', { threadId, err });
        set.delete(res);
      }
    }
    if (set.size === 0) this.byThread.delete(threadId);
  }

  closeAll(): void {
    for (const responses of this.byThread.values()) {
      for (const res of responses) {
        try {
          res.end();
        } catch (err) {
          log.warn('chronicle SSE close failed', { err });
        }
      }
    }
    this.byThread.clear();
  }
}

export const chronicleSseHub = new ChronicleSseHub();
