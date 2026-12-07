/**
 * Container hook contracts for the batch around one provider turn, and the
 * neutral turn and tool events provider adapters emit.
 *
 * A batch goes through these steps, in this order:
 *
 *   1. fetch the pending rows;
 *   2. container commands: user rows are matched against registered commands
 *      before `input` sees the batch, so `input` never sees a command row and
 *      a matched row never reaches the model;
 *   3. `input` filters the rest (gate: a failure fails the batch);
 *   4. admission, where `input_kind` declarations mark pipeline row kinds that
 *      do not count as conversation; then the batch is claimed and the
 *      matched commands run, in batch order, before the turn;
 *   5. `before_agent_start` may narrow or rewrite the batch, add context
 *      entries and turn annotations, or `stop` it; a failure counts as `stop`;
 *   6. the provider runs; its adapter emits `turn_start`,
 *      `tool_execution_end` and `turn_end`;
 *   7. `before_result_delivery` runs when the provider's result arrives and
 *      may `suppress` its text; a failure delivers it;
 *   8. `agent_before_settle` runs after the turn ended normally and may ask
 *      for `retry` (the rows are acknowledged retryable); a failure counts as
 *      a normal end;
 *   9. acknowledge.
 *
 * Every hook may run again for the same batch after a crash or retry; a
 * handler reads and decides, and leaves durable effects to tools and
 * outbound rows. Category semantics live in `@shared/hook-categories.js`.
 * This file has no Bun or database imports, so it is testable on its own.
 */
import {
  defineHookSpec,
  runDirectiveHook,
  runObserverHook,
  HookTimeoutError,
  type HookFailure,
  type HookFailureSink,
  type HookHandler,
  type HookSpec,
  type HookTimer,
} from '@shared/hook-categories.js';

export const containerHookTimer: HookTimer = (delayMs, onTimeout) => {
  const handle = setTimeout(onTimeout, delayMs);
  return () => clearTimeout(handle);
};

import type { MessageInRow } from '../core/db/messages-in.js';
import type { RoutingContext } from '../core/formatter.js';
import type { NeutralAgentEvent, NeutralAgentEventSink, NeutralAgentEventType } from './providers/neutral-events.js';

export const CONTAINER_HOOK_SPECS = Object.freeze({
  command: defineHookSpec({ name: 'command', category: 'directive', async: true, timeoutMs: null, rerun: 'may-rerun' }),
  input: defineHookSpec({ name: 'input', category: 'gate', async: true, timeoutMs: null, rerun: 'may-rerun' }),
  before_agent_start: defineHookSpec({
    name: 'before_agent_start',
    category: 'directive',
    async: true,
    timeoutMs: 120_000,
    rerun: 'may-rerun',
  }),
  agent_before_settle: defineHookSpec({
    name: 'agent_before_settle',
    category: 'directive',
    async: true,
    timeoutMs: 30_000,
    rerun: 'may-rerun',
  }),
  before_result_delivery: defineHookSpec({
    name: 'before_result_delivery',
    category: 'directive',
    async: true,
    timeoutMs: 10_000,
    rerun: 'may-rerun',
  }),
  turn_start: defineHookSpec({
    name: 'turn_start',
    category: 'observer',
    async: true,
    timeoutMs: 10_000,
    rerun: 'at-least-once',
  }),
  turn_end: defineHookSpec({
    name: 'turn_end',
    category: 'observer',
    async: true,
    timeoutMs: 10_000,
    rerun: 'at-least-once',
  }),
  tool_execution_start: defineHookSpec({
    name: 'tool_execution_start',
    category: 'observer',
    async: true,
    timeoutMs: 10_000,
    rerun: 'at-least-once',
  }),
  tool_execution_end: defineHookSpec({
    name: 'tool_execution_end',
    category: 'observer',
    async: true,
    timeoutMs: 10_000,
    rerun: 'at-least-once',
  }),
} satisfies Record<string, HookSpec>);

export type ContainerHookName = keyof typeof CONTAINER_HOOK_SPECS;

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: string;
}

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const [first = '', ...rest] = trimmed.split(/\s+/);
  const name = first
    .slice(1)
    .toLowerCase()
    .replace(/@[a-z0-9_]+$/, '');
  if (!name) return null;
  return { name, args: rest.join(' ') };
}

export interface ContainerCommandContext {
  readonly message: MessageInRow;
  readonly args: string;
  readonly routing: RoutingContext;
  readonly continuation: {
    readonly provider: string;
    readonly current: string | undefined;
    adopt(value: string | undefined): void;
  };
}

/**
 * A slash command the container answers itself. It runs when its batch is
 * claimed, before that batch's turn, so a command that switches the
 * continuation affects the turn that follows it.
 */
export interface ContainerCommand {
  readonly name: string;
  readonly timeoutMs?: number;
  readonly handle: (context: ContainerCommandContext) => void | Promise<void>;
}

export interface MatchedContainerCommand {
  readonly owner: string;
  readonly command: ContainerCommand;
  readonly message: MessageInRow;
  readonly args: string;
}

export function matchContainerCommands(
  commands: ReadonlyMap<string, { readonly owner: string; readonly command: ContainerCommand }>,
  messages: readonly MessageInRow[],
  userText: (message: MessageInRow) => string | null,
): { readonly matched: readonly MatchedContainerCommand[]; readonly rest: MessageInRow[] } {
  const matched: MatchedContainerCommand[] = [];
  const rest: MessageInRow[] = [];
  for (const message of messages) {
    const text = userText(message);
    const parsed = text === null ? null : parseSlashCommand(text);
    const entry = parsed ? commands.get(parsed.name) : undefined;
    if (parsed && entry) matched.push({ ...entry, message, args: parsed.args });
    else rest.push(message);
  }
  return { matched, rest };
}

export async function runContainerCommand(
  entry: MatchedContainerCommand,
  context: Omit<ContainerCommandContext, 'message' | 'args'>,
  onFailure: HookFailureSink,
): Promise<boolean> {
  const outcome = await runDirectiveHook<ContainerCommandContext, { decision: 'handled' }>(
    CONTAINER_HOOK_SPECS.command,
    [
      {
        owner: entry.owner,
        name: entry.command.name,
        timeoutMs: entry.command.timeoutMs,
        handle: async (commandContext) => {
          await entry.command.handle(commandContext);
          return { decision: 'handled' };
        },
      },
    ],
    { ...context, message: entry.message, args: entry.args },
    onFailure,
    containerHookTimer,
  );
  return Boolean(outcome);
}

export interface PipelineInputKinds {
  readonly name: string;
  readonly kinds: readonly string[];
}

export function pipelineKindSet(declarations: readonly PipelineInputKinds[]): ReadonlySet<string> {
  return new Set(declarations.flatMap((declaration) => declaration.kinds));
}

export interface BeforeAgentStartContext {
  readonly batch: readonly MessageInRow[];
  readonly routing: RoutingContext;
  readonly agentGroupId?: string;
  readonly cwd?: string;
}

export type BeforeAgentStartDecision =
  | {
      readonly decision: 'continue';
      /**
       * The rows that go on, replacing the batch. A handler that drops a row
       * has settled it; a rewritten row (such as a task carrying its pre-task
       * script output) replaces the original. Omitted keeps the batch.
       */
      readonly batch?: readonly MessageInRow[];
      readonly context?: readonly string[];
      readonly annotations?: Readonly<Record<string, unknown>>;
    }
  /** The handler has settled the rows and told the user; the batch ends here. */
  | { readonly decision: 'stop'; readonly reason: string };

export interface BeforeAgentStartHandler {
  readonly name: string;
  /** Null waits as long as the handler runs. */
  readonly timeoutMs?: number | null;
  readonly handle: (
    context: BeforeAgentStartContext,
  ) => BeforeAgentStartDecision | undefined | Promise<BeforeAgentStartDecision | undefined>;
}

export type BeforeAgentStartOutcome =
  | {
      readonly decision: 'continue';
      readonly batch: readonly MessageInRow[];
      readonly context: readonly string[];
      readonly annotations: Readonly<Record<string, unknown>>;
    }
  | { readonly decision: 'stop'; readonly reason: string; readonly owner: string };

export const BEFORE_AGENT_START_FAILED = 'extension_handler_failed';

export const BEFORE_AGENT_START_EMPTY = 'batch_empty';

/**
 * Handlers run in extension order and are awaited; each sees the batch the
 * previous one left. The first `stop` ends the batch, and so does a batch
 * left empty. Unlike other directives a failure or timeout also stops: the
 * batch must not reach the provider without a step a feature declared it
 * needs. Context entries and annotations accumulate; a later annotation key
 * wins.
 */
export async function runBeforeAgentStart(
  handlers: readonly (BeforeAgentStartHandler & { readonly owner: string })[],
  context: BeforeAgentStartContext,
  onFailure: HookFailureSink,
): Promise<BeforeAgentStartOutcome> {
  const spec = CONTAINER_HOOK_SPECS.before_agent_start;
  const entries: string[] = [];
  const annotations: Record<string, unknown> = {};
  let batch = context.batch;
  for (const handler of handlers) {
    const timeoutMs = handler.timeoutMs === undefined ? spec.timeoutMs : handler.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let decision: BeforeAgentStartDecision | undefined;
    try {
      const running = Promise.resolve().then(() => handler.handle({ ...context, batch }));
      decision =
        timeoutMs === null
          ? await running
          : await Promise.race([
              running,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new HookTimeoutError(spec.name, timeoutMs)), timeoutMs);
              }),
            ]);
    } catch (error) {
      const failure: HookFailure = {
        hook: spec.name,
        category: spec.category,
        owner: handler.owner,
        handler: handler.name,
        reason: error instanceof HookTimeoutError ? 'timeout' : 'error',
        error,
      };
      try {
        onFailure(failure);
      } catch {}
      return { decision: 'stop', reason: BEFORE_AGENT_START_FAILED, owner: handler.owner };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!decision) continue;
    if (decision.decision === 'stop') return { decision: 'stop', reason: decision.reason, owner: handler.owner };
    if (decision.batch) {
      batch = decision.batch;
      if (batch.length === 0) return { decision: 'stop', reason: BEFORE_AGENT_START_EMPTY, owner: handler.owner };
    }
    entries.push(...(decision.context ?? []));
    Object.assign(annotations, decision.annotations ?? {});
  }
  return {
    decision: 'continue',
    batch,
    context: Object.freeze(entries),
    annotations: Object.freeze(annotations),
  };
}

export interface AgentBeforeSettleContext {
  readonly batch: readonly MessageInRow[];
  readonly outcome: 'success' | 'error';
  readonly resultText: string | null;
  readonly cancelledTaskId: string | null;
}

export type AgentBeforeSettleDecision =
  | { readonly decision: 'continue' }
  /**
   * Leave rows retryable instead of acknowledging them as completed:
   * `messageIds` names them, omitted means the whole batch. The handler
   * records its own evidence; the loop stamps the turn's upstream failure
   * class and ends the container so the Host can replay them.
   */
  | { readonly decision: 'retry'; readonly reason: string; readonly messageIds?: readonly string[] };

export interface AgentBeforeSettleHandler {
  readonly name: string;
  readonly timeoutMs?: number;
  readonly handle: (
    context: AgentBeforeSettleContext,
  ) => AgentBeforeSettleDecision | undefined | Promise<AgentBeforeSettleDecision | undefined>;
}

export async function runAgentBeforeSettle(
  handlers: readonly (AgentBeforeSettleHandler & { readonly owner: string })[],
  context: AgentBeforeSettleContext,
  onFailure: HookFailureSink,
): Promise<
  | { readonly decision: 'settle' }
  | {
      readonly decision: 'retry';
      readonly reason: string;
      readonly owner: string;
      readonly messageIds: readonly string[];
    }
> {
  const outcome = await runDirectiveHook(
    CONTAINER_HOOK_SPECS.agent_before_settle,
    handlers,
    context,
    onFailure,
    containerHookTimer,
  );
  if (!outcome || outcome.decision.decision !== 'retry') return { decision: 'settle' };
  const batchIds = new Set(context.batch.map((message) => message.id));
  const messageIds = outcome.decision.messageIds
    ? outcome.decision.messageIds.filter((id) => batchIds.has(id))
    : [...batchIds];
  return messageIds.length > 0
    ? { decision: 'retry', reason: outcome.decision.reason, owner: outcome.owner, messageIds }
    : { decision: 'settle' };
}

export interface BeforeResultDeliveryContext {
  readonly batch: readonly MessageInRow[];
  readonly text: string;
  readonly visibleOutbound: readonly { readonly id: string; readonly text: string }[];
}

export type BeforeResultDeliveryDecision =
  { readonly decision: 'continue' } | { readonly decision: 'suppress'; readonly reason: string };

export interface BeforeResultDeliveryHandler {
  readonly name: string;
  readonly timeoutMs?: number;
  readonly handle: (
    context: BeforeResultDeliveryContext,
  ) => BeforeResultDeliveryDecision | undefined | Promise<BeforeResultDeliveryDecision | undefined>;
}

export async function runBeforeResultDelivery(
  handlers: readonly (BeforeResultDeliveryHandler & { readonly owner: string })[],
  context: BeforeResultDeliveryContext,
  onFailure: HookFailureSink,
): Promise<
  { readonly decision: 'deliver' } | { readonly decision: 'suppress'; readonly reason: string; readonly owner: string }
> {
  const outcome = await runDirectiveHook(
    CONTAINER_HOOK_SPECS.before_result_delivery,
    handlers,
    context,
    onFailure,
    containerHookTimer,
  );
  return outcome && outcome.decision.decision === 'suppress'
    ? { decision: 'suppress', reason: outcome.decision.reason, owner: outcome.owner }
    : { decision: 'deliver' };
}

export type {
  NeutralAgentEvent,
  NeutralAgentEventSink,
  NeutralAgentEventType,
  NeutralToolExecutionEndEvent,
  NeutralToolExecutionStartEvent,
  NeutralTurnEndEvent,
  NeutralTurnStartEvent,
  ProviderEventTranslator,
} from './providers/neutral-events.js';

export interface NeutralEventObserver<E extends NeutralAgentEvent = NeutralAgentEvent> {
  readonly name: string;
  readonly timeoutMs?: number;
  readonly handle: (event: E) => void | Promise<void>;
}

export function emitNeutralEvent(
  observers: readonly (NeutralEventObserver & { readonly owner: string; readonly type: NeutralAgentEventType })[],
  event: NeutralAgentEvent,
  onFailure: HookFailureSink,
): Promise<void> {
  const handlers: HookHandler<NeutralAgentEvent, unknown>[] = observers
    .filter((observer) => observer.type === event.type)
    .map((observer) => ({
      owner: observer.owner,
      name: observer.name,
      timeoutMs: observer.timeoutMs,
      handle: observer.handle as (event: NeutralAgentEvent) => void | Promise<void>,
    }));
  return runObserverHook(CONTAINER_HOOK_SPECS[event.type], handlers, event, onFailure, containerHookTimer);
}

export function neutralEventSink(
  observers: readonly (NeutralEventObserver & { readonly owner: string; readonly type: NeutralAgentEventType })[],
  onFailure: HookFailureSink,
): NeutralAgentEventSink {
  return { emit: (event) => emitNeutralEvent(observers, event, onFailure) };
}
