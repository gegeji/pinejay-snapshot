/**
 * `api.on('inbound' | 'before_wake' | 'wake')`: the categorized Host hooks
 * around writing an inbound message and waking its session.
 *
 * Merge rules:
 * - `inbound` (transform): a pipeline in registration order over the
 *   message content before it is written. Never short-circuits.
 * - `before_wake` (transform): each handler returns context entries to add;
 *   the chain passes the entries collected so far.
 * - `wake` (observer): broadcast to every observer in registration order.
 *
 * Errors: the hook boundary records a failing or timed-out handler with its
 * extension id; a transform goes on with the value before that handler, a
 * failing `before_wake` handler adds nothing, and an observer failure never
 * stops the wake. A hook with no handlers returns its input at once.
 */
import type { ExtensionContext } from '../../../shared/contracts/extension-context.js';
import type { HostExtensionEvent, HostExtensionRegistrations } from '../../../shared/contracts/host-extension.js';
import {
  HOST_HOOK_SPECS,
  type BeforeWakeContext,
  type InboundContent,
  type InboundHookContext,
  type WakeContextEntry,
  type WakeObservation,
} from '../../../shared/contracts/host-hooks.js';
import { installWakeHooks } from '../../container/request-wake.js';
import { installInboundEnrichment } from '../../router.js';
import { createHookBoundary, type HookBoundary } from '../handler-boundary.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { requireNamedHandler, unique } from '../extension-scope.js';

type HookRegistrations = Pick<HostExtensionRegistrations, 'inboundHooks' | 'beforeWakeHooks' | 'wakeObservers'>;

export function hostHooksApi(scope: ExtensionScope): ApiPart<'on'> {
  const { store } = scope;
  const add = <H extends { readonly name: string }>(
    label: string,
    list: { extensionId: string; hook: H }[],
    hook: H,
  ): void => {
    unique(
      label,
      list.map((entry) => `${entry.extensionId}/${entry.hook.name}`),
      `${scope.id}/${hook.name}`,
    );
    list.push({ extensionId: scope.id, hook });
  };
  return {
    on: ((event: 'inbound' | 'before_wake' | 'wake', hook: { readonly name: string; readonly handle: unknown }) => {
      requireNamedHandler(scope, `${event} hook`, hook);
      if (event === 'inbound')
        add('inbound hook', store.inboundHooks, hook as HookRegistrations['inboundHooks'][number]['hook']);
      else if (event === 'before_wake') {
        add('before_wake hook', store.beforeWakeHooks, hook as HookRegistrations['beforeWakeHooks'][number]['hook']);
      } else if (event === 'wake') {
        add('wake observer', store.wakeObservers, hook as HookRegistrations['wakeObservers'][number]['hook']);
      } else throw new Error(`Unknown Host hook in ${scope.id}: ${String(event)}`);
    }) as ApiPart<'on'>['on'],
  };
}

export function runInboundHooks(
  boundary: HookBoundary,
  registrations: HookRegistrations,
  content: InboundContent,
  context: InboundHookContext,
): Promise<InboundContent> {
  if (registrations.inboundHooks.length === 0) return Promise.resolve(content);
  return boundary.transform(
    HOST_HOOK_SPECS.inbound,
    registrations.inboundHooks.map(({ extensionId, hook }) => ({
      extensionId,
      name: hook.name,
      timeoutMs: hook.timeoutMs,
      handle: (value: InboundContent) => hook.handle(value, context),
    })),
    content,
    {
      causationId: context.messageId,
      sessionId: context.sessionId,
      agentGroupId: context.agentGroupId,
    } satisfies ExtensionContext,
  );
}

export function runBeforeWakeHooks(
  boundary: HookBoundary,
  registrations: HookRegistrations,
  context: BeforeWakeContext,
): Promise<readonly WakeContextEntry[]> {
  if (registrations.beforeWakeHooks.length === 0) return Promise.resolve(Object.freeze([]));
  return boundary.transform<readonly WakeContextEntry[]>(
    HOST_HOOK_SPECS.before_wake,
    registrations.beforeWakeHooks.map(({ extensionId, hook }) => ({
      extensionId,
      name: hook.name,
      timeoutMs: hook.timeoutMs,
      handle: async (entries: readonly WakeContextEntry[]) => {
        const added = await hook.handle(entries, context);
        return added && added.length > 0 ? Object.freeze([...entries, ...added]) : undefined;
      },
    })),
    Object.freeze([]),
    {
      causationId: context.messageIds[0] ?? context.sessionId,
      sessionId: context.sessionId,
      agentGroupId: context.agentGroupId,
    },
  );
}

export function runWakeObservers(
  boundary: HookBoundary,
  registrations: HookRegistrations,
  observation: WakeObservation,
): Promise<void> {
  if (registrations.wakeObservers.length === 0) return Promise.resolve();
  return boundary.observe(
    HOST_HOOK_SPECS.wake,
    registrations.wakeObservers.map(({ extensionId, hook }) => ({
      extensionId,
      name: hook.name,
      timeoutMs: hook.timeoutMs,
      handle: (value: WakeObservation) => hook.handle(value),
    })),
    observation,
    {
      causationId: observation.target?.messageId ?? observation.sessionId,
      sessionId: observation.sessionId,
      agentGroupId: observation.agentGroupId,
    },
  );
}

export function installHostHooks(
  record: (event: HostExtensionEvent) => string,
  registrations: HookRegistrations,
): void {
  const boundary = createHookBoundary({ record });
  installInboundEnrichment((content, context) => runInboundHooks(boundary, registrations, content, context));
  installWakeHooks({
    beforeWake: (context) => runBeforeWakeHooks(boundary, registrations, context),
    observe: (observation) => runWakeObservers(boundary, registrations, observation),
  });
}
