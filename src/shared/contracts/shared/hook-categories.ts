/**
 * Hook categories shared by the Host and container extension runners.
 *
 * Every hook belongs to exactly one category, and the category alone decides
 * how several handlers combine and what a failure or timeout means:
 *
 *   - `observer`: return value ignored; every handler runs; a failure is
 *     recorded and the next handler still runs.
 *   - `transform`: handlers run in extension order, each sees the previous
 *     result; a failed handler's rewrite is dropped and the previous value
 *     carries on (fail-open).
 *   - `directive`: handlers run in extension order; the first decision other
 *     than "continue" wins and later handlers are not called; a failure counts
 *     as "continue".
 *   - `gate`: handlers run in extension order; the first denial wins; a
 *     failure or timeout counts as a denial (fail-closed).
 *
 * A timed-out handler is abandoned, not cancelled: its promise may still
 * settle later and its result is ignored. Handlers therefore only read data
 * and return a decision; durable side effects go through the core with a
 * dedupe key (see `effects.ts`).
 *
 * This file is pure: no Node or Bun imports and no runtime globals, so the
 * container can load it. Each side passes its own timer to the runners.
 */

export const HOOK_CATEGORIES = ['observer', 'transform', 'directive', 'gate'] as const;
export type HookCategory = (typeof HOOK_CATEGORIES)[number];

export const HOOK_RERUN_MODES = ['may-rerun', 'at-least-once', 'per-start', 'read-only', 'declared'] as const;
export type HookRerun = (typeof HOOK_RERUN_MODES)[number];

export type ReplayDeclaration = 'safe' | 'never';
export const DEFAULT_REPLAY: ReplayDeclaration = 'never';

export function replayOf(value: { readonly replay?: ReplayDeclaration } | null | undefined): ReplayDeclaration {
  return value?.replay === 'safe' ? 'safe' : DEFAULT_REPLAY;
}

export interface HookSpec {
  readonly name: string;
  readonly category: HookCategory;
  readonly async: boolean;
  readonly timeoutMs: number | null;
  readonly rerun: HookRerun;
}

export function defineHookSpec(spec: HookSpec): Readonly<HookSpec> {
  if (!spec.name) throw new Error('Hook spec needs a name');
  if (!HOOK_CATEGORIES.includes(spec.category)) throw new Error(`Unknown hook category: ${String(spec.category)}`);
  if (!HOOK_RERUN_MODES.includes(spec.rerun)) throw new Error(`Unknown hook rerun mode: ${String(spec.rerun)}`);
  if (spec.timeoutMs !== null && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    throw new Error(`Hook ${spec.name} timeout must be a positive finite number or null`);
  }
  return Object.freeze({ ...spec });
}

export interface HookHandler<I, R> {
  readonly owner: string;
  readonly name: string;
  readonly handle: (input: I) => R | Promise<R>;
  readonly timeoutMs?: number | null;
}

export interface HookFailure {
  readonly hook: string;
  readonly category: HookCategory;
  readonly owner: string;
  readonly handler: string;
  readonly reason: 'error' | 'timeout';
  readonly error: unknown;
}

export type HookFailureSink = (failure: HookFailure) => void;

export type HookTimer = (delayMs: number, onTimeout: () => void) => () => void;

export type GateVerdict = { readonly allow: true } | { readonly allow: false; readonly reason: string };

export const GATE_HANDLER_FAILED = 'extension_handler_failed';

export interface HookDecision {
  readonly decision: string;
}

export interface DirectiveOutcome<D extends HookDecision> {
  readonly decision: D;
  readonly owner: string;
  readonly handler: string;
}

export class HookTimeoutError extends Error {
  constructor(
    readonly hook: string,
    readonly timeoutMs: number,
  ) {
    super(`Hook ${hook} handler timed out after ${timeoutMs} ms`);
    this.name = 'HookTimeoutError';
  }
}

type Settled<R> = { readonly ok: true; readonly value: R } | { readonly ok: false; readonly failure: HookFailure };

function failureOf(spec: HookSpec, handler: HookHandler<unknown, unknown>, error: unknown): HookFailure {
  return {
    hook: spec.name,
    category: spec.category,
    owner: handler.owner,
    handler: handler.name,
    reason: error instanceof HookTimeoutError ? 'timeout' : 'error',
    error,
  };
}

async function settle<I, R>(
  spec: HookSpec,
  handler: HookHandler<I, R>,
  input: I,
  timer: HookTimer,
): Promise<Settled<R>> {
  const timeoutMs = handler.timeoutMs === undefined ? spec.timeoutMs : handler.timeoutMs;
  let disarm: (() => void) | undefined;
  try {
    const running = Promise.resolve().then(() => handler.handle(input));
    const value =
      timeoutMs === null
        ? await running
        : await Promise.race([
            running,
            new Promise<never>((_, reject) => {
              disarm = timer(timeoutMs, () => reject(new HookTimeoutError(spec.name, timeoutMs)));
            }),
          ]);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, failure: failureOf(spec, handler as HookHandler<unknown, unknown>, error) };
  } finally {
    if (disarm) disarm();
  }
}

function requireCategory(spec: HookSpec, category: HookCategory): void {
  if (spec.category !== category) {
    throw new Error(`Hook ${spec.name} is a ${spec.category} hook, not ${category}`);
  }
}

function report(onFailure: HookFailureSink, failure: HookFailure): void {
  try {
    onFailure(failure);
  } catch {}
}

export async function runObserverHook<I>(
  spec: HookSpec,
  handlers: readonly HookHandler<I, unknown>[],
  input: I,
  onFailure: HookFailureSink,
  timer: HookTimer,
): Promise<void> {
  requireCategory(spec, 'observer');
  for (const handler of handlers) {
    const outcome = await settle(spec, handler, input, timer);
    if (!outcome.ok) report(onFailure, outcome.failure);
  }
}

export async function runTransformHook<T>(
  spec: HookSpec,
  handlers: readonly HookHandler<T, T | undefined>[],
  initial: T,
  onFailure: HookFailureSink,
  timer: HookTimer,
): Promise<T> {
  requireCategory(spec, 'transform');
  let value = initial;
  for (const handler of handlers) {
    const outcome = await settle(spec, handler, value, timer);
    if (!outcome.ok) report(onFailure, outcome.failure);
    else if (outcome.value !== undefined) value = outcome.value;
  }
  return value;
}

export async function runDirectiveHook<I, D extends HookDecision>(
  spec: HookSpec,
  handlers: readonly HookHandler<I, D | undefined>[],
  input: I,
  onFailure: HookFailureSink,
  timer: HookTimer,
): Promise<DirectiveOutcome<D> | null> {
  requireCategory(spec, 'directive');
  for (const handler of handlers) {
    const outcome = await settle(spec, handler, input, timer);
    if (!outcome.ok) {
      report(onFailure, outcome.failure);
      continue;
    }
    const decision = outcome.value;
    if (decision && decision.decision !== 'continue') {
      return Object.freeze({ decision, owner: handler.owner, handler: handler.name });
    }
  }
  return null;
}

export async function runGateHook<I>(
  spec: HookSpec,
  handlers: readonly HookHandler<I, GateVerdict>[],
  input: I,
  onFailure: HookFailureSink,
  timer: HookTimer,
): Promise<GateVerdict & { readonly owner?: string }> {
  requireCategory(spec, 'gate');
  for (const handler of handlers) {
    const outcome = await settle(spec, handler, input, timer);
    if (!outcome.ok) {
      report(onFailure, outcome.failure);
      return Object.freeze({ allow: false, reason: GATE_HANDLER_FAILED, owner: handler.owner });
    }
    const verdict = outcome.value;
    if (!verdict || verdict.allow !== true) {
      const reason = verdict && verdict.allow === false && verdict.reason ? verdict.reason : 'denied';
      return Object.freeze({ allow: false, reason, owner: handler.owner });
    }
  }
  return Object.freeze({ allow: true });
}

export class HookFailureDeduper {
  private readonly seen = new Map<string, { lastReportedAt: number; suppressed: number }>();

  constructor(
    private readonly windowMs = 10 * 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  admit(failure: HookFailure): { readonly suppressedSinceLast: number } | null {
    const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
    const key = [failure.hook, failure.owner, failure.handler, failure.reason, message].join('\u0000');
    const entry = this.seen.get(key);
    const at = this.now();
    if (!entry) {
      this.seen.set(key, { lastReportedAt: at, suppressed: 0 });
      return { suppressedSinceLast: 0 };
    }
    if (at - entry.lastReportedAt < this.windowMs) {
      entry.suppressed += 1;
      return null;
    }
    const suppressedSinceLast = entry.suppressed;
    entry.lastReportedAt = at;
    entry.suppressed = 0;
    return { suppressedSinceLast };
  }
}
