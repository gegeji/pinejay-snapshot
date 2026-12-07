/**
 * Channel extension points: button callbacks, inbound policies, send
 * methods, channel adapters and logical-channel templates.
 *
 * Merge rules:
 * - Callbacks: exclusive per prefix. Dispatch takes the one prefix the
 *   callback data starts with; a prefix that starts another (or is started by
 *   it) fails startup, so no tap depends on registration order.
 * - Inbound policies: short-circuit; the first policy that claims an event
 *   decides it. A failing `claims` is recorded and counts as not claimed;
 *   failing `accepts` and `handle` are recorded and rethrown, so the adapter
 *   fails closed on a claimed event.
 * - Send methods: a pipeline in registration order over the send plan, for
 *   the methods that serve the channel type. A failing method is recorded and
 *   the plan goes on as the method received it. With none, the plan is sent
 *   unchanged.
 * - Adapters: exclusive per channel name.
 * - Logical-channel templates: exclusive; read at call time, since the
 *   provider may set up after its consumer. A failure is recorded and
 *   rethrown; the binding card reports it.
 * - Other errors: a failing callback is recorded and rethrown.
 */
import type { LogicalChannelTemplates } from '../../../shared/contracts/shared/logical-channel-binding-card.js';
import type { HostExtensionEvent, HostExtensionRegistrations } from '../../../shared/contracts/host-extension.js';
import {
  HOST_HOOK_SPECS,
  type ChannelInboundEvent,
  type ChannelSendContext,
  type ChannelSendPlan,
} from '../../../shared/contracts/host-hooks.js';
import { installChannelSendMethods } from '../../delivery/delivery-chat-send.js';
import { createHookBoundary, type HookBoundary } from '../handler-boundary.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { requireNamedHandler, rethrow, unique } from '../extension-scope.js';

export function channelsApi(
  scope: ExtensionScope,
): ApiPart<
  | 'registerChannelCallback'
  | 'registerChannelInboundPolicy'
  | 'registerChannelSendMethod'
  | 'registerChannelAdapter'
  | 'provideLogicalChannelTemplates'
  | 'logicalChannelTemplates'
> {
  const { store } = scope;
  return {
    registerChannelCallback: (callback) => {
      if (!callback?.prefix || typeof callback.handle !== 'function') {
        throw new Error(`Invalid channel callback in ${scope.id}`);
      }
      const prefixes = store.channelCallbacks.map((entry) => entry.callback.prefix);
      unique('channel callback prefix', prefixes, callback.prefix);
      const overlapping = prefixes.find(
        (other) => other.startsWith(callback.prefix) || callback.prefix.startsWith(other),
      );
      if (overlapping) throw new Error(`Overlapping channel callback prefix: ${callback.prefix} and ${overlapping}`);
      store.channelCallbacks.push({
        extensionId: scope.id,
        callback: {
          prefix: callback.prefix,
          handle: (ctx) =>
            scope.call(
              `channel-callback/${callback.prefix}`,
              { causationId: ctx.callback.id },
              false,
              () => callback.handle(ctx),
              rethrow,
            ),
        },
      });
    },
    registerChannelInboundPolicy: (policy) => {
      requireNamedHandler(scope, 'channel inbound policy', policy);
      if (typeof policy.claims !== 'function' || typeof policy.accepts !== 'function') {
        throw new Error(`Invalid channel inbound policy in ${scope.id}`);
      }
      unique(
        'channel inbound policy',
        store.channelInboundPolicies.map((entry) => `${entry.extensionId}/${entry.policy.name}`),
        `${scope.id}/${policy.name}`,
      );
      const step = <T>(name: string, event: ChannelInboundEvent, run: () => T, failed: (error: unknown) => T): T =>
        scope.sync(
          `channel-inbound-policy/${policy.name}/${name}`,
          { causationId: event.messageId },
          false,
          run,
          failed,
        );
      store.channelInboundPolicies.push({
        extensionId: scope.id,
        policy: {
          name: policy.name,
          ...(policy.channelTypes ? { channelTypes: policy.channelTypes } : {}),
          claims: (event) =>
            step(
              'claims',
              event,
              () => policy.claims(event),
              () => false,
            ),
          accepts: (event) => step('accepts', event, () => policy.accepts(event), rethrow),
          handle: (event) => step('handle', event, () => policy.handle(event), rethrow),
        },
      });
    },
    registerChannelSendMethod: (method) => {
      requireNamedHandler(scope, 'channel send method', method);
      unique(
        'channel send method',
        store.channelSendMethods.map((entry) => `${entry.extensionId}/${entry.method.name}`),
        `${scope.id}/${method.name}`,
      );
      store.channelSendMethods.push({ extensionId: scope.id, method });
    },
    registerChannelAdapter: (name, registration) => {
      if (typeof registration?.factory !== 'function') throw new Error(`Invalid channel adapter in ${scope.id}`);
      unique(
        'channel adapter',
        store.channelAdapters.map((entry) => entry.name),
        name,
      );
      store.channelAdapters.push({ extensionId: scope.id, name, registration });
    },
    provideLogicalChannelTemplates: (templates) => {
      if (typeof templates?.create !== 'function') {
        throw new Error(`Invalid logical-channel templates in ${scope.id}`);
      }
      if (store.logicalChannelTemplates) {
        throw new Error(
          `Logical-channel templates are provided by both ${store.logicalChannelTemplates.extensionId} and ${scope.id}`,
        );
      }
      store.logicalChannelTemplates = {
        extensionId: scope.id,
        templates: Object.freeze<LogicalChannelTemplates>({
          create: (input) =>
            scope.sync(
              'logical-channel-templates/create',
              { causationId: input.thread },
              false,
              () => templates.create(input),
              rethrow,
            ),
        }),
      };
    },
    logicalChannelTemplates: () => store.logicalChannelTemplates?.templates ?? null,
  };
}

function servesChannel(channelTypes: readonly string[] | undefined, channelType: string): boolean {
  return channelTypes === undefined || channelTypes.includes(channelType);
}

export async function runChannelSendMethods(
  boundary: HookBoundary,
  registrations: Pick<HostExtensionRegistrations, 'channelSendMethods'>,
  plan: ChannelSendPlan,
  context: ChannelSendContext,
): Promise<ChannelSendPlan> {
  const serving = registrations.channelSendMethods.filter(({ method }) =>
    servesChannel(method.channelTypes, context.channelType),
  );
  if (serving.length === 0) return plan;
  return boundary.transform(
    HOST_HOOK_SPECS.channel_send_method,
    serving.map(({ extensionId, method }) => ({
      extensionId,
      name: method.name,
      timeoutMs: method.timeoutMs,
      handle: (value: ChannelSendPlan) => method.handle(value, context),
    })),
    plan,
    {
      deliveryId: context.messageId,
      sessionId: context.sessionId,
      agentGroupId: context.agentGroupId,
    },
  );
}

export function installChannelSendMethodHooks(
  record: (event: HostExtensionEvent) => string,
  registrations: Pick<HostExtensionRegistrations, 'channelSendMethods'>,
): void {
  const boundary = createHookBoundary({ record });
  installChannelSendMethods((plan, context) => runChannelSendMethods(boundary, registrations, plan, context));
}
