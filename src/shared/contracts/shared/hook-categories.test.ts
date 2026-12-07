import { afterEach, describe, expect, it, vi } from 'vitest';

import * as shared from './hook-categories.js';
import {
  defineHookSpec,
  GATE_HANDLER_FAILED,
  HookFailureDeduper,
  replayOf,
  type GateVerdict,
  type HookDecision,
  type HookFailure,
  type HookFailureSink,
  type HookHandler,
  type HookSpec,
  type HookTimer,
} from './hook-categories.js';

const timer: HookTimer = (delayMs, onTimeout) => {
  const handle = setTimeout(onTimeout, delayMs);
  return () => clearTimeout(handle);
};
const runObserverHook = <I>(s: HookSpec, h: readonly HookHandler<I, unknown>[], i: I, f: HookFailureSink) =>
  shared.runObserverHook(s, h, i, f, timer);
const runTransformHook = <T>(s: HookSpec, h: readonly HookHandler<T, T | undefined>[], i: T, f: HookFailureSink) =>
  shared.runTransformHook(s, h, i, f, timer);
const runDirectiveHook = <I, D extends HookDecision>(
  s: HookSpec,
  h: readonly HookHandler<I, D | undefined>[],
  i: I,
  f: HookFailureSink,
) => shared.runDirectiveHook(s, h, i, f, timer);
const runGateHook = <I>(s: HookSpec, h: readonly HookHandler<I, GateVerdict>[], i: I, f: HookFailureSink) =>
  shared.runGateHook(s, h, i, f, timer);

const spec = (category: 'observer' | 'transform' | 'directive' | 'gate', timeoutMs: number | null = 50) =>
  defineHookSpec({ name: `test-${category}`, category, async: true, timeoutMs, rerun: 'may-rerun' });

function handler<I, R>(owner: string, handle: (input: I) => R | Promise<R>, timeoutMs?: number): HookHandler<I, R> {
  return { owner, name: `${owner}-handler`, handle, timeoutMs };
}

const never = () => new Promise<never>(() => undefined);

afterEach(() => {
  vi.useRealTimers();
});

describe('hook specs', () => {
  it('rejects an unknown category, an unknown rerun mode and a non-positive bound', () => {
    expect(() =>
      defineHookSpec({ name: 'x', category: 'filter' as never, async: true, timeoutMs: null, rerun: 'may-rerun' }),
    ).toThrow('Unknown hook category');
    expect(() =>
      defineHookSpec({ name: 'x', category: 'observer', async: true, timeoutMs: null, rerun: 'sometimes' as never }),
    ).toThrow('Unknown hook rerun mode');
    expect(() =>
      defineHookSpec({ name: 'x', category: 'observer', async: true, timeoutMs: 0, rerun: 'may-rerun' }),
    ).toThrow('positive finite');
  });

  it('refuses to run a hook under another category', async () => {
    await expect(runObserverHook(spec('gate'), [], undefined, () => undefined)).rejects.toThrow('not observer');
  });

  it('treats an absent replay declaration as never', () => {
    expect(replayOf(undefined)).toBe('never');
    expect(replayOf({})).toBe('never');
    expect(replayOf({ replay: 'safe' })).toBe('safe');
  });
});

describe('observer hooks', () => {
  it('runs every handler in order even when one throws or times out', async () => {
    const calls: string[] = [];
    const failures: HookFailure[] = [];
    await runObserverHook(
      spec('observer', 20),
      [
        handler('a', () => {
          calls.push('a');
          throw new Error('a broke');
        }),
        handler('b', () => {
          calls.push('b');
          return never();
        }),
        handler('c', () => {
          calls.push('c');
        }),
      ],
      undefined,
      (failure) => failures.push(failure),
    );
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(failures.map((failure) => [failure.owner, failure.reason])).toEqual([
      ['a', 'error'],
      ['b', 'timeout'],
    ]);
  });

  it('keeps going when the failure sink itself throws', async () => {
    const calls: string[] = [];
    await runObserverHook(
      spec('observer'),
      [
        handler('a', () => {
          throw new Error('x');
        }),
        handler('b', () => {
          calls.push('b');
        }),
      ],
      undefined,
      () => {
        throw new Error('sink broke');
      },
    );
    expect(calls).toEqual(['b']);
  });
});

describe('transform hooks', () => {
  it('chains in order, keeps the value on undefined and drops a failed rewrite', async () => {
    const failures: HookFailure[] = [];
    const result = await runTransformHook<string>(
      spec('transform', 20),
      [
        handler('a', (value) => `${value}+a`),
        handler('b', () => undefined),
        handler('c', () => {
          throw new Error('c broke');
        }),
        handler('d', () => never()),
        handler('e', async (value) => `${value}+e`),
      ],
      'start',
      (failure) => failures.push(failure),
    );
    expect(result).toBe('start+a+e');
    expect(failures.map((failure) => [failure.owner, failure.reason])).toEqual([
      ['c', 'error'],
      ['d', 'timeout'],
    ]);
  });

  it('uses a handler bound over the spec default', async () => {
    const failures: HookFailure[] = [];
    const result = await runTransformHook<number>(
      spec('transform', null),
      [handler('slow', () => never(), 10)],
      1,
      (failure) => failures.push(failure),
    );
    expect(result).toBe(1);
    expect(failures[0]?.reason).toBe('timeout');
  });
});

describe('directive hooks', () => {
  it('lets the first non-continue decision win and stops there', async () => {
    const calls: string[] = [];
    const outcome = await runDirectiveHook<undefined, { decision: string; note?: string }>(
      spec('directive'),
      [
        handler('a', () => {
          calls.push('a');
          return { decision: 'continue' };
        }),
        handler('b', () => {
          calls.push('b');
          return undefined;
        }),
        handler('c', () => {
          calls.push('c');
          return { decision: 'handled', note: 'c' };
        }),
        handler('d', () => {
          calls.push('d');
          return { decision: 'handled', note: 'd' };
        }),
      ],
      undefined,
      () => undefined,
    );
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(outcome).toEqual({ decision: { decision: 'handled', note: 'c' }, owner: 'c', handler: 'c-handler' });
  });

  it('treats a failure or timeout as continue', async () => {
    const failures: HookFailure[] = [];
    const outcome = await runDirectiveHook<undefined, { decision: string }>(
      spec('directive', 20),
      [
        handler('a', () => {
          throw new Error('broke');
        }),
        handler('b', () => never()),
      ],
      undefined,
      (failure) => failures.push(failure),
    );
    expect(outcome).toBeNull();
    expect(failures).toHaveLength(2);
  });
});

describe('gate hooks', () => {
  it('allows when every handler allows, and the first denial wins', async () => {
    expect(
      await runGateHook(spec('gate'), [handler('a', () => ({ allow: true as const }))], 1, () => undefined),
    ).toEqual({ allow: true });
    const calls: string[] = [];
    const verdict = await runGateHook(
      spec('gate'),
      [
        handler('a', () => {
          calls.push('a');
          return { allow: false as const, reason: 'nope' };
        }),
        handler('b', () => {
          calls.push('b');
          return { allow: true as const };
        }),
      ],
      1,
      () => undefined,
    );
    expect(verdict).toEqual({ allow: false, reason: 'nope', owner: 'a' });
    expect(calls).toEqual(['a']);
  });

  it('denies when a handler throws, times out or returns nothing', async () => {
    const failures: HookFailure[] = [];
    const thrown = await runGateHook(
      spec('gate'),
      [
        handler('a', () => {
          throw new Error('broke');
        }),
      ],
      1,
      (failure) => failures.push(failure),
    );
    expect(thrown).toEqual({ allow: false, reason: GATE_HANDLER_FAILED, owner: 'a' });
    const timedOut = await runGateHook(spec('gate', 10), [handler('b', () => never())], 1, (failure) =>
      failures.push(failure),
    );
    expect(timedOut).toEqual({ allow: false, reason: GATE_HANDLER_FAILED, owner: 'b' });
    const empty = await runGateHook(spec('gate'), [handler('c', () => undefined as never)], 1, () => undefined);
    expect(empty).toEqual({ allow: false, reason: 'denied', owner: 'c' });
    expect(failures.map((failure) => failure.reason)).toEqual(['error', 'timeout']);
  });
});

describe('failure deduper', () => {
  const failure = (message: string): HookFailure => ({
    hook: 'h',
    category: 'observer',
    owner: 'ext',
    handler: 'one',
    reason: 'error',
    error: new Error(message),
  });

  it('reports the first failure, folds repeats inside the window and reports again with the count', () => {
    let now = 0;
    const deduper = new HookFailureDeduper(1000, () => now);
    expect(deduper.admit(failure('x'))).toEqual({ suppressedSinceLast: 0 });
    now = 10;
    expect(deduper.admit(failure('x'))).toBeNull();
    expect(deduper.admit(failure('x'))).toBeNull();
    expect(deduper.admit(failure('y'))).toEqual({ suppressedSinceLast: 0 });
    now = 1500;
    expect(deduper.admit(failure('x'))).toEqual({ suppressedSinceLast: 2 });
  });
});
