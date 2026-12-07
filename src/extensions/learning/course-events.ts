import type http from 'http';

import { log } from '../../shared/log.js';
import { encodeCourseCursor } from './course-stream-cursor.js';

export const COURSE_EVENTS_HEARTBEAT_MS = 25_000;

interface Subscriber {
  res: http.ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
}

export interface CourseEventsClock {
  now(): number;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
}

const realClock: CourseEventsClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  },
};

export class CourseEventHub {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private last = 0;

  constructor(private readonly clock: CourseEventsClock = realClock) {}

  subscribe(courseKey: string, res: http.ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write('retry: 3000\n: connected\n\n');
    const subscriber: Subscriber = {
      res,
      heartbeat: this.clock.setInterval(() => {
        try {
          res.write(': keep-alive\n\n');
        } catch {
          this.remove(courseKey, subscriber);
        }
      }, COURSE_EVENTS_HEARTBEAT_MS),
    };
    let set = this.subscribers.get(courseKey);
    if (!set) this.subscribers.set(courseKey, (set = new Set()));
    set.add(subscriber);
    res.on('close', () => this.remove(courseKey, subscriber));
  }

  publish(courseKey: string): void {
    const set = this.subscribers.get(courseKey);
    if (!set || set.size === 0) return;
    this.last = Math.max(this.last + 1, this.clock.now());
    const cursor = encodeCourseCursor(new Date(this.last).toISOString(), '~');
    const frame = `data: ${JSON.stringify({ type: 'changed', cursor })}\n\n`;
    for (const subscriber of [...set]) {
      try {
        subscriber.res.write(frame);
      } catch (err) {
        log.warn('course events: write failed, dropping the connection', { courseKey, err });
        this.remove(courseKey, subscriber);
      }
    }
  }

  closeAll(): void {
    for (const [courseKey, set] of [...this.subscribers]) {
      for (const subscriber of [...set]) {
        this.remove(courseKey, subscriber);
        try {
          subscriber.res.end();
        } catch {}
      }
    }
  }

  subscriberCount(courseKey: string): number {
    return this.subscribers.get(courseKey)?.size ?? 0;
  }

  private remove(courseKey: string, subscriber: Subscriber): void {
    clearInterval(subscriber.heartbeat);
    const set = this.subscribers.get(courseKey);
    if (!set) return;
    set.delete(subscriber);
    if (set.size === 0) this.subscribers.delete(courseKey);
  }
}

export const courseEvents = new CourseEventHub();

export function notifyCourseChanged(courseKey: string): void {
  courseEvents.publish(courseKey);
}
