import { classifyExtensionFailure, extensionFailureSeverity } from '../../shared/contracts/shared/failure.js';
import { extensionCausationId, type ExtensionContext } from '../../shared/contracts/extension-context.js';
import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';
import {
  HookFailureDeduper,
  runDirectiveHook,
  runGateHook,
  runObserverHook,
  runTransformHook,
  type GateVerdict,
  type HookDecision,
  type HookFailureSink,
  type HookHandler,
  type HookSpec,
  type HookTimer,
} from '../../shared/contracts/shared/hook-categories.js';

const hostHookTimer: HookTimer = (delayMs, onTimeout) => {
  const handle = setTimeout(onTimeout, delayMs);
  return () => clearTimeout(handle);
};

export interface ExtensionHandler<T> {
  readonly extensionId: string;
  readonly hook: string;
  readonly handle: (context: ExtensionContext) => T | Promise<T>;
}

export interface ExtensionInvocationResult<T> {
  readonly values: readonly T[];
  readonly rejected: boolean;
}

function recordFailure(
  handler: Pick<ExtensionHandler<unknown>, 'extensionId' | 'hook'>,
  context: ExtensionContext,
  gate: boolean,
  error: unknown,
  record: (event: HostExtensionEvent) => string,
): void {
  const failureClass = classifyExtensionFailure(error);
  record({
    severity: extensionFailureSeverity(failureClass),
    summary: `Extension ${handler.extensionId}/${handler.hook} failed`,
    agentGroupId: context.agentGroupId,
    sessionId: context.sessionId,
    taskId: context.taskId,
    causationId: extensionCausationId(context),
    detail: {
      kind: 'extension.handler-failed',
      componentId: handler.extensionId,
      hook: handler.hook,
      failureClass,
      error: error instanceof Error ? error.message : String(error),
      gated: gate,
    },
  });
}

export function invokeExtensionHandlerSync<T>(
  handler: ExtensionHandler<T>,
  context: ExtensionContext,
  gate: boolean,
  record: (event: HostExtensionEvent) => string,
  onFailure: (error: unknown) => T,
): T {
  try {
    return handler.handle(context) as T;
  } catch (error) {
    recordFailure(handler, context, gate, error, record);
    return onFailure(error);
  }
}

export async function invokeExtensionHandlerAsync<T>(
  handler: ExtensionHandler<T>,
  context: ExtensionContext,
  gate: boolean,
  record: (event: HostExtensionEvent) => string,
  onFailure: (error: unknown) => T,
): Promise<T> {
  try {
    return await handler.handle(context);
  } catch (error) {
    recordFailure(handler, context, gate, error, record);
    return onFailure(error);
  }
}

export async function invokeExtensionHandlers<T>(
  handlers: readonly ExtensionHandler<T>[],
  context: ExtensionContext,
  gate: boolean,
  record: (event: HostExtensionEvent) => string,
): Promise<ExtensionInvocationResult<T>> {
  const values: T[] = [];
  let rejected = false;
  for (const handler of handlers) {
    try {
      values.push(await handler.handle(context));
    } catch (error) {
      recordFailure(handler, context, gate, error, record);
      if (gate) rejected = true;
    }
  }
  return Object.freeze({ values: Object.freeze(values), rejected });
}

export interface CategorizedHostHandler<I, R> {
  readonly extensionId: string;
  readonly name: string;
  readonly handle: (input: I) => R | Promise<R>;
  readonly timeoutMs?: number | null;
}

export function createHookBoundary(options: {
  readonly record: (event: HostExtensionEvent) => string;
  readonly dedupeWindowMs?: number;
  readonly now?: () => number;
}) {
  const deduper = new HookFailureDeduper(options.dedupeWindowMs, options.now);
  const sink =
    (context: ExtensionContext): HookFailureSink =>
    (failure) => {
      const admitted = deduper.admit(failure);
      if (!admitted) return;
      const failureClass =
        failure.reason === 'timeout' ? 'upstream-transient' : classifyExtensionFailure(failure.error);
      options.record({
        severity: failure.category === 'gate' ? 'error' : extensionFailureSeverity(failureClass),
        summary: `Extension ${failure.owner}/${failure.hook} ${failure.reason === 'timeout' ? 'timed out' : 'failed'}`,
        agentGroupId: context.agentGroupId,
        sessionId: context.sessionId,
        taskId: context.taskId,
        causationId: extensionCausationId(context),
        detail: {
          kind: 'extension.handler-failed',
          componentId: failure.owner,
          hook: failure.hook,
          handler: failure.handler,
          category: failure.category,
          reason: failure.reason,
          failureClass,
          error: failure.error instanceof Error ? failure.error.message : String(failure.error),
          gated: failure.category === 'gate',
          suppressedSinceLast: admitted.suppressedSinceLast,
        },
      });
    };
  const toHandlers = <I, R>(handlers: readonly CategorizedHostHandler<I, R>[]): HookHandler<I, R>[] =>
    handlers.map((handler) => ({
      owner: handler.extensionId,
      name: handler.name,
      handle: handler.handle,
      timeoutMs: handler.timeoutMs,
    }));
  return Object.freeze({
    observe: <I>(
      spec: HookSpec,
      handlers: readonly CategorizedHostHandler<I, unknown>[],
      input: I,
      context: ExtensionContext,
    ) => runObserverHook(spec, toHandlers(handlers), input, sink(context), hostHookTimer),
    transform: <T>(
      spec: HookSpec,
      handlers: readonly CategorizedHostHandler<T, T | undefined>[],
      initial: T,
      context: ExtensionContext,
    ) => runTransformHook(spec, toHandlers(handlers), initial, sink(context), hostHookTimer),
    direct: <I, D extends HookDecision>(
      spec: HookSpec,
      handlers: readonly CategorizedHostHandler<I, D | undefined>[],
      input: I,
      context: ExtensionContext,
    ) => runDirectiveHook(spec, toHandlers(handlers), input, sink(context), hostHookTimer),
    gate: <I>(
      spec: HookSpec,
      handlers: readonly CategorizedHostHandler<I, GateVerdict>[],
      input: I,
      context: ExtensionContext,
    ) => runGateHook(spec, toHandlers(handlers), input, sink(context), hostHookTimer),
  });
}

export type HookBoundary = ReturnType<typeof createHookBoundary>;
