import { writeStructuredError } from './structured-events.js';
import type { MessageInRow } from './db/messages-in.js';
import type { RoutingContext } from './formatter.js';
import type { ProviderUsage } from '../shared/providers/types.js';

export interface TurnObserver {
  name: string;
  owner: string;
  onTurnStart?(ctx: TurnObserverContext): void | Promise<void>;
  onTurnEnd?(ctx: TurnObserverContext, outcome: TurnOutcome): void | Promise<void>;
}

export interface TurnObserverContext {
  readonly turnId: string | null;
  readonly taskId?: string | null;
  readonly deliveryId?: string | null;
  readonly sessionId: string;
  readonly agentGroupId?: string;
  readonly cwd?: string;
  readonly providerName?: string;
  readonly routing: RoutingContext;
  readonly initialBatchMessages: readonly MessageInRow[];
  readonly prompt: string;
  readonly turnStartTs: number;
  readonly annotations: Readonly<Record<string, unknown>>;
  readonly hookFailures: { count: number };
}

export type TurnOutcome =
  | {
      kind: 'completed';
      resultText: string | null;
      sdkEvents: Array<Record<string, unknown>>;
      firstOutboundId: string | null;
      latencyMs: number;
      usage: ProviderUsage | null | undefined;
    }
  | {
      kind: 'error';
      errorMessage: string;
      latencyMs: number;
    };

export function createTurnObserverContext(input: Omit<TurnObserverContext, 'hookFailures'>): TurnObserverContext {
  return { ...input, hookFailures: { count: 0 } };
}

export async function runTurnStart(observers: readonly TurnObserver[], ctx: TurnObserverContext): Promise<void> {
  for (const observer of observers) {
    if (!observer.onTurnStart) continue;
    try {
      await observer.onTurnStart(ctx);
    } catch (err) {
      recordHookFailure(observer, 'onTurnStart', ctx, err);
    }
  }
}

export async function runTurnEnd(
  observers: readonly TurnObserver[],
  ctx: TurnObserverContext,
  outcome: TurnOutcome,
): Promise<void> {
  for (const observer of observers) {
    if (!observer.onTurnEnd) continue;
    try {
      await observer.onTurnEnd(ctx, outcome);
    } catch (err) {
      recordHookFailure(observer, 'onTurnEnd', ctx, err);
    }
  }
}

function recordHookFailure(
  observer: TurnObserver,
  phase: 'onTurnStart' | 'onTurnEnd',
  ctx: TurnObserverContext,
  err: unknown,
): void {
  ctx.hookFailures.count += 1;
  const rawError = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  // eslint-disable-next-line no-console
  console.error(`[turn-observers] ${observer.name} (${observer.owner}) ${phase} threw: ${rawError}`);

  writeStructuredError({
    severity: 'warn',
    summary: `Turn lifecycle hook '${observer.name}' (${observer.owner}) failed in ${phase}`,
    taskId: ctx.taskId,
    causationId: ctx.turnId ?? ctx.taskId ?? ctx.deliveryId,
    detail: {
      kind: 'agent.turn-hook-failed',
      hookName: observer.name,
      hookOwner: observer.owner,
      componentId: observer.owner,
      phase,
      rawError,
      stack,
      turnHookFailureCount: ctx.hookFailures.count,
    },
  });
}
