import { AsyncLocalStorage } from 'node:async_hooks';
import type { OutcomeTracker } from './outcome-tracker.ts';

export interface TaskContext {
  taskId: string;
  seriesId: string | null;
  sessionId: string;
  tracker: OutcomeTracker | null;
}

const storage = new AsyncLocalStorage<TaskContext>();

export async function runWithTaskContext<T>(ctx: TaskContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function currentTaskContext(): TaskContext | undefined {
  return storage.getStore();
}
