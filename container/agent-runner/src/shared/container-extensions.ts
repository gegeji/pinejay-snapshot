import { clearContainerToolInFlight, setContainerToolInFlight } from '../core/db/connection.js';
import type { MessageInRow } from '../core/db/messages-in.js';
import type { AgentProvider } from './providers/types.js';
import type { TurnObserver } from '../core/turn-observers.js';
import { writeStructuredError } from '../core/structured-events.js';
import type { WriteStructuredErrorInput } from '../core/structured-events.js';
import { classifyExtensionFailure } from '@shared/failure.js';
import type { HookFailureSink } from '@shared/hook-categories.js';
import {
  pipelineKindSet,
  type AgentBeforeSettleHandler,
  type BeforeAgentStartHandler,
  type BeforeResultDeliveryHandler,
  type ContainerCommand,
  type NeutralAgentEventType,
  type NeutralEventObserver,
  type NeutralToolExecutionEndEvent,
  type NeutralTurnEndEvent,
  type NeutralTurnStartEvent,
  type PipelineInputKinds,
} from './agent-hooks.js';

export interface ContainerExtensionContext {
  readonly turnId?: string | null;
  readonly taskId?: string | null;
  readonly deliveryId?: string | null;
  readonly causationId?: string | null;
  readonly sessionId?: string | null;
  readonly agentGroupId?: string | null;
}

export type ContainerBatchStage = 'turn' | 'follow-up';

export interface ContainerInputHandler {
  readonly name: string;
  readonly handle: (
    messages: MessageInRow[],
    context: { readonly stage: ContainerBatchStage },
  ) => MessageInRow[] | Promise<MessageInRow[]>;
}

export interface ContainerActiveProvider {
  readonly name: string;
  readonly provider: AgentProvider;
}

export interface ContainerToolWatchdog {
  setToolInFlight(tool: string, declaredTimeoutMs: number | null): void;
  clearToolInFlight(): void;
}

export interface ContainerExtensionRuntimeServices {
  readonly provider: () => ContainerActiveProvider | null;
  readonly watchdog: ContainerToolWatchdog;
}

export interface ContainerExtensionAPI {
  readonly settings: Readonly<Record<string, unknown>>;
  provider(): ContainerActiveProvider | null;
  readonly watchdog: ContainerToolWatchdog;
  readonly events: {
    record(
      context: ContainerExtensionContext,
      event: Omit<WriteStructuredErrorInput, 'causationId' | 'taskId'>,
    ): string | undefined;
  };
  registerTurnObserver(observer: TurnObserver): void;
  on(event: 'input', handler: ContainerInputHandler): void;
  on(event: 'input_kind', declaration: PipelineInputKinds): void;
  on(event: 'before_agent_start', handler: BeforeAgentStartHandler): void;
  on(event: 'agent_before_settle', handler: AgentBeforeSettleHandler): void;
  on(event: 'before_result_delivery', handler: BeforeResultDeliveryHandler): void;
  on(event: 'turn_start', observer: NeutralEventObserver<NeutralTurnStartEvent>): void;
  on(event: 'turn_end', observer: NeutralEventObserver<NeutralTurnEndEvent>): void;
  on(event: 'tool_execution_end', observer: NeutralEventObserver<NeutralToolExecutionEndEvent>): void;
  registerCommand(command: ContainerCommand): void;
}

export const CORE_CONTAINER_COMMANDS: ReadonlySet<string> = new Set(['clear']);

type Owned<T> = T & { readonly owner: string };

export interface ContainerExtensionRuntime {
  readonly observers: ReadonlyMap<string, readonly TurnObserver[]>;
  readonly input: readonly ContainerInputHandler[];
  readonly commands: ReadonlyMap<string, { readonly owner: string; readonly command: ContainerCommand }>;
  readonly pipelineKinds: ReadonlySet<string>;
  readonly beforeAgentStart: readonly Owned<BeforeAgentStartHandler>[];
  readonly agentBeforeSettle: readonly Owned<AgentBeforeSettleHandler>[];
  readonly beforeResultDelivery: readonly Owned<BeforeResultDeliveryHandler>[];
  readonly neutralObservers: readonly Owned<NeutralEventObserver & { readonly type: NeutralAgentEventType }>[];
}

export function containerHookFailureSink(context: ContainerExtensionContext = {}): HookFailureSink {
  return (failure) => {
    const failureClass = failure.reason === 'timeout' ? 'upstream-transient' : classifyExtensionFailure(failure.error);
    writeStructuredError({
      severity: failure.category === 'gate' || failure.hook === 'before_agent_start' ? 'error' : 'warn',
      summary: `Container extension ${failure.owner}/${failure.hook} ${failure.reason === 'timeout' ? 'timed out' : 'failed'}`,
      taskId: context.taskId,
      causationId: context.causationId ?? context.deliveryId ?? context.taskId ?? context.turnId,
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
      },
    });
  };
}

export interface ContainerExtension {
  readonly id: string;
  readonly owner: string | null;
  readonly setup: (api: ContainerExtensionAPI) => void;
}

export function defineContainerExtension(extension: ContainerExtension): Readonly<ContainerExtension> {
  if (!extension.id || typeof extension.setup !== 'function') throw new Error('Invalid container extension');
  if (extension.owner !== null && (typeof extension.owner !== 'string' || !extension.owner)) {
    throw new Error(`Container extension ${extension.id} must name its owning Host extension or null`);
  }
  return Object.freeze(extension);
}

const defaultRuntimeServices: ContainerExtensionRuntimeServices = Object.freeze({
  provider: () => null,
  watchdog: Object.freeze({
    setToolInFlight: setContainerToolInFlight,
    clearToolInFlight: clearContainerToolInFlight,
  }),
});

export function composeContainerExtensions(
  extensions: readonly ContainerExtension[],
  settings: Readonly<Record<string, unknown>> = Object.freeze({}),
  overrides: Partial<ContainerExtensionRuntimeServices> = {},
): ContainerExtensionRuntime {
  const services: ContainerExtensionRuntimeServices = { ...defaultRuntimeServices, ...overrides };
  const result = new Map<string, readonly TurnObserver[]>();
  const observerNames = new Set<string>();
  const input: ContainerInputHandler[] = [];
  const hookNames = new Set<string>();
  const commands = new Map<string, { readonly owner: string; readonly command: ContainerCommand }>();
  const pipelineDeclarations: PipelineInputKinds[] = [];
  const beforeAgentStart: Owned<BeforeAgentStartHandler>[] = [];
  const agentBeforeSettle: Owned<AgentBeforeSettleHandler>[] = [];
  const beforeResultDelivery: Owned<BeforeResultDeliveryHandler>[] = [];
  const neutralObservers: Owned<NeutralEventObserver & { readonly type: NeutralAgentEventType }>[] = [];
  for (const [position, extension] of extensions.entries()) {
    if (!extension?.id || typeof extension.setup !== 'function')
      throw new Error(`Invalid container extension at ${position}`);
    if (result.has(extension.id)) throw new Error(`Duplicate container extension: ${extension.id}`);
    const observers: TurnObserver[] = [];
    const api: ContainerExtensionAPI = Object.freeze({
      settings,
      provider: () => services.provider(),
      watchdog: services.watchdog,
      events: Object.freeze({
        record(context: ContainerExtensionContext, event: Omit<WriteStructuredErrorInput, 'causationId' | 'taskId'>) {
          return writeStructuredError({
            ...event,
            taskId: context.taskId,
            causationId: context.causationId ?? context.deliveryId ?? context.taskId ?? context.turnId,
            detail: { ...event.detail, componentId: extension.id },
          } as WriteStructuredErrorInput);
        },
      }),
      registerTurnObserver(observer: TurnObserver) {
        if (
          !observer.name ||
          (typeof observer.onTurnStart !== 'function' && typeof observer.onTurnEnd !== 'function')
        ) {
          throw new Error(`Invalid turn observer in ${extension.id}`);
        }
        if (observerNames.has(observer.name)) throw new Error(`Duplicate turn observer: ${observer.name}`);
        observerNames.add(observer.name);
        observers.push(observer);
      },
      on(event: string, handler: { readonly name: string; readonly handle?: unknown; readonly kinds?: unknown }) {
        const declaration = event === 'input_kind';
        if (!handler?.name || (declaration ? !Array.isArray(handler.kinds) : typeof handler.handle !== 'function')) {
          throw new Error(`Invalid ${event} handler in ${extension.id}`);
        }
        const qualified = `${event}/${extension.id}/${handler.name}`;
        if (hookNames.has(qualified)) throw new Error(`Duplicate container hook: ${qualified}`);
        hookNames.add(qualified);
        const owned = { ...handler, owner: extension.id };
        if (event === 'input') input.push(handler as ContainerInputHandler);
        else if (event === 'input_kind') pipelineDeclarations.push(handler as PipelineInputKinds);
        else if (event === 'before_agent_start') beforeAgentStart.push(owned as Owned<BeforeAgentStartHandler>);
        else if (event === 'agent_before_settle') agentBeforeSettle.push(owned as Owned<AgentBeforeSettleHandler>);
        else if (event === 'before_result_delivery') {
          beforeResultDelivery.push(owned as Owned<BeforeResultDeliveryHandler>);
        } else if (event === 'turn_start' || event === 'turn_end' || event === 'tool_execution_end') {
          neutralObservers.push({ ...(owned as Owned<NeutralEventObserver>), type: event });
        } else throw new Error(`Unknown container hook: ${String(event)}`);
      },
      registerCommand(command: ContainerCommand) {
        if (!command?.name || typeof command.handle !== 'function' || command.name !== command.name.toLowerCase()) {
          throw new Error(`Invalid container command in ${extension.id}`);
        }
        if (command.name.startsWith('/')) throw new Error(`Container command names omit the slash: ${command.name}`);
        if (CORE_CONTAINER_COMMANDS.has(command.name)) {
          throw new Error(`Container command /${command.name} belongs to the loop`);
        }
        const existing = commands.get(command.name);
        if (existing) {
          throw new Error(`Duplicate container command /${command.name}: ${existing.owner} and ${extension.id}`);
        }
        commands.set(command.name, { owner: extension.id, command });
      },
    } as ContainerExtensionAPI);
    extension.setup(api);
    result.set(extension.id, Object.freeze(observers));
  }
  return Object.freeze({
    observers: result,
    input: Object.freeze(input),
    commands,
    pipelineKinds: pipelineKindSet(pipelineDeclarations),
    beforeAgentStart: Object.freeze(beforeAgentStart),
    agentBeforeSettle: Object.freeze(agentBeforeSettle),
    beforeResultDelivery: Object.freeze(beforeResultDelivery),
    neutralObservers: Object.freeze(neutralObservers),
  });
}

export async function runInputHandlers(
  handlers: readonly ContainerInputHandler[],
  messages: MessageInRow[],
  stage: ContainerBatchStage,
): Promise<MessageInRow[]> {
  let kept = messages;
  for (const handler of handlers) kept = await handler.handle(kept, { stage });
  return kept;
}
