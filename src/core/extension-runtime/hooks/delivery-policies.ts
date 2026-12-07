/**
 * `addDeliveryPolicy` and `addDeliveryPolicyFactory`: stages every outbound
 * message passes through before and after the channel send.
 *
 * Merge rule: a pipeline in registration order. At each stage a policy sees
 * the message as the previous policy left it; the first `skip` ends the stage
 * for the later policies, and the last presentation set wins.
 * `cancelBeforeAttempt` short-circuits on the first reason. `completeAttempt`
 * is broadcast: every policy gets it with its own state. Each policy keeps its
 * own state between its stages; the core sees one opaque state. With no
 * policies the chain lets every message through unchanged.
 *
 * The core's own policy (question cards get their `pending_questions` row) is
 * not an extension: composeDeliveryPolicy appends it after every extension
 * policy, so a stage an extension policy ends with `skip` never reaches it.
 *
 * Errors: a failing stage is recorded and rethrown, which fails that delivery
 * attempt; delivery retries it like any other failed attempt.
 */
import type {
  DeliveryPolicy,
  DeliveryPolicyCompletionInput,
  DeliveryPolicyDependencies,
  DeliveryPolicyPresentation,
  DeliveryPolicyStageInput,
  DeliveryPolicyStageResult,
} from '../../../shared/contracts/delivery-policy.js';
import type { HostExtensionEvent, HostExtensionRegistrations } from '../../../shared/contracts/host-extension.js';
import { interactiveDeliveryPolicy } from '../../interactive/delivery-policy.js';
import { invokeExtensionHandlerAsync } from '../handler-boundary.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { deliveryContext, rethrow } from '../extension-scope.js';

function wrapPolicy(
  scope: ExtensionScope,
  policy: DeliveryPolicy,
  record: (event: HostExtensionEvent) => string,
): DeliveryPolicy {
  const invoke = <T>(
    hook: string,
    input: { message: { id: string }; session: DeliveryPolicyStageInput['session'] },
    run: () => Promise<T>,
  ) =>
    invokeExtensionHandlerAsync(
      { extensionId: scope.id, hook, handle: run },
      deliveryContext(input.message.id, input.session.id, input.session.agent_group_id),
      false,
      record,
      rethrow,
    );
  return {
    componentId: policy.componentId,
    cancelBeforeAttempt: policy.cancelBeforeAttempt?.bind(policy),
    afterContentParsed: (input) =>
      invoke('delivery-policy/afterContentParsed', input, () => policy.afterContentParsed(input)),
    afterDestinationAuthorized: (input) =>
      invoke('delivery-policy/afterDestinationAuthorized', input, () => policy.afterDestinationAuthorized(input)),
    beforeChannelSend: (input) =>
      invoke('delivery-policy/beforeChannelSend', input, () => policy.beforeChannelSend(input)),
    completeAttempt: (input) => invoke('delivery-policy/completeAttempt', input, () => policy.completeAttempt(input)),
  };
}

export function deliveryPoliciesApi(scope: ExtensionScope): ApiPart<'addDeliveryPolicy' | 'addDeliveryPolicyFactory'> {
  return {
    addDeliveryPolicy: (value) => {
      const policy = wrapPolicy(scope, value, scope.record);
      scope.store.deliveryPolicies.push(policy);
      scope.store.deliveryPolicyEntries.push({ extensionId: scope.id, policy });
    },
    addDeliveryPolicyFactory: (value) => {
      const factory = (deps: DeliveryPolicyDependencies) => {
        const record = (event: HostExtensionEvent): string =>
          scope.sink() ? scope.record(event) : String(deps.recordRuntimeEvent(event));
        return wrapPolicy(scope, value(deps), record);
      };
      scope.store.deliveryPolicyFactories.push(factory);
      scope.store.deliveryPolicyEntries.push({ extensionId: scope.id, factory });
    },
  };
}

const POLICY_METHODS = [
  'afterContentParsed',
  'afterDestinationAuthorized',
  'beforeChannelSend',
  'completeAttempt',
] as const satisfies readonly (keyof DeliveryPolicy)[];

interface DeliveryPolicyChainState {
  readonly chain: readonly unknown[];
}

function isChainState(value: unknown, length: number): value is DeliveryPolicyChainState {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as DeliveryPolicyChainState).chain) &&
    (value as DeliveryPolicyChainState).chain.length === length
  );
}

function validatePolicy(policy: DeliveryPolicy): void {
  if (!policy.componentId) throw new Error('delivery policy is missing componentId');
  for (const method of POLICY_METHODS) {
    if (typeof policy[method] !== 'function') {
      throw new Error(`delivery policy ${policy.componentId} is missing ${method}`);
    }
  }
}

const PASS_THROUGH: Readonly<DeliveryPolicy> = Object.freeze({
  componentId: 'none',
  cancelBeforeAttempt: () => null,
  afterContentParsed: async (input: DeliveryPolicyStageInput) => ({
    decision: 'continue' as const,
    message: input.message,
    state: input.state,
  }),
  afterDestinationAuthorized: async (input: DeliveryPolicyStageInput) => ({
    decision: 'continue' as const,
    message: input.message,
    state: input.state,
  }),
  beforeChannelSend: async (input: DeliveryPolicyStageInput) => ({
    decision: 'continue' as const,
    message: input.message,
    state: input.state,
  }),
  completeAttempt: async () => {},
});

export function composeDeliveryPolicyChain(policies: readonly DeliveryPolicy[]): Readonly<DeliveryPolicy> {
  if (policies.length === 0) return PASS_THROUGH;
  for (const policy of policies) validatePolicy(policy);
  const cancelBeforeAttempt: DeliveryPolicy['cancelBeforeAttempt'] = (messageId, session) => {
    for (const policy of policies) {
      const reason = policy.cancelBeforeAttempt?.(messageId, session);
      if (reason) return reason;
    }
    return null;
  };
  if (policies.length === 1) {
    const [only] = policies;
    return Object.freeze({
      componentId: only.componentId,
      cancelBeforeAttempt,
      afterContentParsed: (input: DeliveryPolicyStageInput) => only.afterContentParsed(input),
      afterDestinationAuthorized: (input: DeliveryPolicyStageInput) => only.afterDestinationAuthorized(input),
      beforeChannelSend: (input: DeliveryPolicyStageInput) => only.beforeChannelSend(input),
      completeAttempt: (input: DeliveryPolicyCompletionInput) => only.completeAttempt(input),
    });
  }
  const statesOf = (state: unknown): unknown[] =>
    isChainState(state, policies.length) ? [...state.chain] : policies.map(() => state);
  const stage =
    (method: 'afterContentParsed' | 'afterDestinationAuthorized' | 'beforeChannelSend') =>
    async (input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult> => {
      const states = statesOf(input.state);
      let message = input.message;
      let presentation: DeliveryPolicyPresentation | undefined;
      for (const [index, policy] of policies.entries()) {
        const result = await policy[method]({ message, session: input.session, state: states[index] });
        states[index] = result.state;
        message = result.message;
        if (result.decision === 'skip') return { ...result, state: { chain: states } };
        if (result.presentation) presentation = result.presentation;
      }
      return {
        decision: 'continue',
        message,
        state: { chain: states },
        ...(presentation ? { presentation } : {}),
      };
    };
  return Object.freeze({
    componentId: policies.map((policy) => policy.componentId).join('+'),
    cancelBeforeAttempt,
    afterContentParsed: stage('afterContentParsed'),
    afterDestinationAuthorized: stage('afterDestinationAuthorized'),
    beforeChannelSend: stage('beforeChannelSend'),
    completeAttempt: async (input: DeliveryPolicyCompletionInput) => {
      const states = statesOf(input.state);
      for (const [index, policy] of policies.entries()) {
        await policy.completeAttempt({ ...input, state: states[index] });
      }
    },
  });
}

export function composeDeliveryPolicy(
  registrations: Pick<HostExtensionRegistrations, 'deliveryPolicyEntries'>,
  dependencies: DeliveryPolicyDependencies,
): Readonly<DeliveryPolicy> {
  return composeDeliveryPolicyChain([
    ...registrations.deliveryPolicyEntries.map((entry) =>
      'factory' in entry ? entry.factory(dependencies) : entry.policy,
    ),
    interactiveDeliveryPolicy,
  ]);
}
