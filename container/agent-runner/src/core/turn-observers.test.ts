import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { ensurePendingDir } from './db/runtime-events-pending.js';
import { _setRuntimeEventsDirResolverForTests } from './structured-events.js';
import { initTestRuntimeContext, clearTestRuntimeContext } from './runtime-context.js';
import {
  runTurnStart,
  runTurnEnd,
  createTurnObserverContext,
  type TurnObserver,
  type TurnObserverContext,
  type TurnOutcome,
} from './turn-observers.js';
import type { RoutingContext } from './formatter.js';

const ROUTING: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };

function makeCtx(overrides: Partial<Parameters<typeof createTurnObserverContext>[0]> = {}): TurnObserverContext {
  return createTurnObserverContext({
    turnId: 'turn-1',
    sessionId: 'sess-1',
    routing: ROUTING,
    initialBatchMessages: [],
    prompt: 'prompt',
    turnStartTs: Date.now(),
    annotations: {},
    ...overrides,
  });
}

const COMPLETED_OUTCOME: TurnOutcome = {
  kind: 'completed',
  resultText: 'ok',
  sdkEvents: [],
  firstOutboundId: null,
  latencyMs: 5,
  usage: null,
};

describe('turn-observers scheduler', () => {
  let pendingDir: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-turn-observers-'));
    ensurePendingDir(pendingDir);
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    initTestRuntimeContext({ agentGroupId: 'g1', sessionId: 'sess-1', incarnationId: 'inc-1' });
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    clearTestRuntimeContext();
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  function pendingEvents(): Array<Record<string, unknown>> {
    return fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>);
  }

  function hookFailedEvents(): Array<{
    summary: string;
    detail: {
      hookName: string;
      hookOwner: string;
      phase: string;
      rawError: string;
      stack?: string;
      turnHookFailureCount: number;
    };
  }> {
    return pendingEvents()
      .filter((row) => String(row.kind) === 'agent.turn-hook-failed')
      .map((row) => ({
        summary: String(row.summary),
        detail: JSON.parse(String(row.detail_json)) as {
          hookName: string;
          hookOwner: string;
          phase: string;
          rawError: string;
          stack?: string;
          turnHookFailureCount: number;
        },
      }));
  }

  describe('dispatch order', () => {
    it('runTurnStart calls onTurnStart hooks in array order', async () => {
      const order: string[] = [];
      const observers: TurnObserver[] = [
        { name: 'a', owner: 'owner-a', onTurnStart: () => void order.push('a') },
        { name: 'b', owner: 'owner-b', onTurnStart: () => void order.push('b') },
        { name: 'c', owner: 'owner-c', onTurnStart: () => void order.push('c') },
      ];
      await runTurnStart(observers, makeCtx());
      expect(order).toEqual(['a', 'b', 'c']);
    });

    it('runTurnEnd calls onTurnEnd hooks in array order', async () => {
      const order: string[] = [];
      const observers: TurnObserver[] = [
        { name: 'a', owner: 'owner-a', onTurnEnd: () => void order.push('a') },
        { name: 'b', owner: 'owner-b', onTurnEnd: () => void order.push('b') },
        { name: 'c', owner: 'owner-c', onTurnEnd: () => void order.push('c') },
      ];
      await runTurnEnd(observers, makeCtx(), COMPLETED_OUTCOME);
      expect(order).toEqual(['a', 'b', 'c']);
    });

    it('skips observers that declare no onTurnStart/onTurnEnd without disturbing order', async () => {
      const order: string[] = [];
      const observers: TurnObserver[] = [
        { name: 'a', owner: 'owner-a', onTurnStart: () => void order.push('a') },
        { name: 'no-start', owner: 'owner-x' },
        { name: 'b', owner: 'owner-b', onTurnStart: () => void order.push('b') },
      ];
      await runTurnStart(observers, makeCtx());
      expect(order).toEqual(['a', 'b']);
    });
  });

  describe('a throwing observer does not stop the dispatch or propagate', () => {
    it('onTurnStart: a later observer still runs after an earlier one throws, and the call does not reject', async () => {
      const order: string[] = [];
      const observers: TurnObserver[] = [
        {
          name: 'broken',
          owner: 'owner-broken',
          onTurnStart: () => {
            throw new Error('boom');
          },
        },
        { name: 'survivor', owner: 'owner-survivor', onTurnStart: () => void order.push('survivor') },
      ];
      await expect(runTurnStart(observers, makeCtx())).resolves.toBeUndefined();
      expect(order).toEqual(['survivor']);
    });

    it('onTurnEnd: a later observer still runs after an earlier one throws (async throw included)', async () => {
      const order: string[] = [];
      const observers: TurnObserver[] = [
        {
          name: 'broken-sync',
          owner: 'owner-broken',
          onTurnEnd: () => {
            throw new Error('sync boom');
          },
        },
        {
          name: 'broken-async',
          owner: 'owner-broken-async',
          onTurnEnd: async () => {
            throw new Error('async boom');
          },
        },
        { name: 'survivor', owner: 'owner-survivor', onTurnEnd: () => void order.push('survivor') },
      ];
      await expect(runTurnEnd(observers, makeCtx(), COMPLETED_OUTCOME)).resolves.toBeUndefined();
      expect(order).toEqual(['survivor']);
    });

    it('emits agent.turn-hook-failed with hookName/hookOwner/phase and the raw error text', async () => {
      const observers: TurnObserver[] = [
        {
          name: 'setCurrentTurn',
          owner: 'session-state',
          onTurnStart: () => {
            throw new Error('outbound db unavailable');
          },
        },
      ];
      await runTurnStart(observers, makeCtx());

      const events = hookFailedEvents();
      expect(events).toHaveLength(1);
      expect(events[0]?.detail.hookName).toBe('setCurrentTurn');
      expect(events[0]?.detail.hookOwner).toBe('session-state');
      expect(events[0]?.detail.phase).toBe('onTurnStart');
      expect(events[0]?.detail.rawError).toBe('outbound db unavailable');
      expect(events[0]?.summary).toContain('setCurrentTurn');
      expect(events[0]?.summary).toContain('session-state');
    });

    it('a non-Error throw still produces a readable rawError via String()', async () => {
      const observers: TurnObserver[] = [
        {
          name: 'weird',
          owner: 'owner-weird',
          onTurnEnd: () => {
            // eslint-disable-next-line @typescript-eslint/no-throw-literal
            throw 'not an Error instance';
          },
        },
      ];
      await runTurnEnd(observers, makeCtx(), COMPLETED_OUTCOME);
      const events = hookFailedEvents();
      expect(events).toHaveLength(1);
      expect(events[0]?.detail.rawError).toBe('not an Error instance');
      expect(events[0]?.detail.stack).toBeUndefined();
    });
  });

  describe('turnHookFailureCount (magnitude field)', () => {
    function countByHookName(): Record<string, number> {
      return Object.fromEntries(hookFailedEvents().map((e) => [e.detail.hookName, e.detail.turnHookFailureCount]));
    }

    it('increments per failure within one runTurnStart call', async () => {
      const observers: TurnObserver[] = [
        {
          name: 'first',
          owner: 'owner-1',
          onTurnStart: () => {
            throw new Error('one');
          },
        },
        {
          name: 'second',
          owner: 'owner-2',
          onTurnStart: () => {
            throw new Error('two');
          },
        },
      ];
      await runTurnStart(observers, makeCtx());
      expect(countByHookName()).toEqual({ first: 1, second: 2 });
    });

    it('keeps counting across separate runTurnStart/runTurnEnd calls that share one ctx — the true per-turn count', async () => {
      const ctx = makeCtx();
      const startObservers: TurnObserver[] = [
        {
          name: 'start-broken',
          owner: 'owner-a',
          onTurnStart: () => {
            throw new Error('start failure');
          },
        },
      ];
      const endObservers: TurnObserver[] = [
        {
          name: 'end-broken',
          owner: 'owner-b',
          onTurnEnd: () => {
            throw new Error('end failure');
          },
        },
      ];
      await runTurnStart(startObservers, ctx);
      await runTurnEnd(endObservers, ctx, COMPLETED_OUTCOME);
      expect(countByHookName()).toEqual({ 'start-broken': 1, 'end-broken': 2 });
    });

    it('a fresh ctx (a new turn) starts the count back at zero', async () => {
      const broken: TurnObserver = {
        name: 'broken',
        owner: 'owner-a',
        onTurnStart: () => {
          throw new Error('boom');
        },
      };
      await runTurnStart([broken], makeCtx());
      const firstTurnEvents = hookFailedEvents();
      expect(firstTurnEvents.map((e) => e.detail.turnHookFailureCount)).toEqual([1]);

      await runTurnStart([broken], makeCtx());
      const allEvents = hookFailedEvents();
      const secondTurnCount = allEvents.length - firstTurnEvents.length;
      expect(secondTurnCount).toBe(1);
      expect(allEvents.every((e) => e.detail.turnHookFailureCount === 1)).toBe(true);
    });
  });
});
