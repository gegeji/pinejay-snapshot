import { describe, it, expect } from 'bun:test';
import { runWithTaskContext, currentTaskContext, type TaskContext } from './task-context.ts';

describe('task-context', () => {
  it('returns undefined outside any run', () => {
    expect(currentTaskContext()).toBeUndefined();
  });

  it('propagates context across awaits', async () => {
    const ctx: TaskContext = { taskId: 't-1', seriesId: 's-1', sessionId: 'sess-1', tracker: null };

    await runWithTaskContext(ctx, async () => {
      expect(currentTaskContext()).toBe(ctx);
      await Promise.resolve();
      expect(currentTaskContext()).toBe(ctx);
      await new Promise((r) => setTimeout(r, 1));
      expect(currentTaskContext()).toBe(ctx);
    });

    expect(currentTaskContext()).toBeUndefined();
  });

  it('isolates concurrent runs', async () => {
    const ctxA: TaskContext = { taskId: 't-A', seriesId: 's-A', sessionId: 'sess-A', tracker: null };
    const ctxB: TaskContext = { taskId: 't-B', seriesId: 's-B', sessionId: 'sess-B', tracker: null };

    const seen: Array<string | undefined> = [];

    await Promise.all([
      runWithTaskContext(ctxA, async () => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(currentTaskContext()?.taskId);
      }),
      runWithTaskContext(ctxB, async () => {
        await new Promise((r) => setTimeout(r, 2));
        seen.push(currentTaskContext()?.taskId);
      }),
    ]);

    expect(seen.sort()).toEqual(['t-A', 't-B']);
  });
});
