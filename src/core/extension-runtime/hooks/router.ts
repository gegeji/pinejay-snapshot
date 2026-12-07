/**
 * `addRouterExtensions` and `addRouterPolicies`: what features may do while
 * the router handles an inbound message.
 *
 * Merge rules:
 * - Interceptors: short-circuit in registration order. The first one that
 *   reports the message handled ends the chain and the message does not reach
 *   the agent. A failing interceptor is recorded and counts as "not handled",
 *   so the message still reaches the agent rather than being dropped after the
 *   channel acknowledged it.
 * - Router policies: the two request gates (channel registration, logical-channel
 *   binding) are optional and exclusive. A router with neither keeps its default
 *   (a recorded drop, no binding card). Access control is not a slot: sender
 *   resolution and the access gates belong to the core (`src/core/permissions/`),
 *   so no extension list can turn them off. A failing request gate is recorded
 *   and rethrown, which ends that routing call.
 */
import {
  DEFAULT_INTERCEPTOR_BRANCHES,
  INTERCEPTOR_BRANCHES,
  type RouterExtensionContribution,
  type RouterExtensions,
} from '../../../shared/contracts/router-extension.js';
import type {
  RouterPolicies,
  RouterPolicyContribution,
  RouterPolicyName,
} from '../../../shared/contracts/router-policy.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { rethrow } from '../extension-scope.js';

export function routerApi(scope: ExtensionScope): ApiPart<'addRouterExtensions' | 'addRouterPolicies'> {
  return {
    addRouterExtensions: (value) => {
      scope.ownComponent(value.componentId);
      scope.store.routerExtensions.push({
        ...value,
        interceptors: value.interceptors?.map((interceptor) => ({
          ...interceptor,
          intercept: (ctx) =>
            scope.call(
              `inbound/${interceptor.name}`,
              {
                causationId: ctx.event.message.id,
                sessionId: ctx.session?.id ?? null,
                agentGroupId: ctx.agentGroup.id,
              },
              false,
              () => interceptor.intercept(ctx),
              () => ({ handled: false }),
            ),
        })),
      });
    },
    addRouterPolicies: (value) => {
      scope.ownComponent(value.componentId);
      const p = value.policies;
      scope.store.routerPolicies.push({
        ...value,
        policies: {
          channelRequestGate:
            p.channelRequestGate &&
            ((mg, event) =>
              scope.call(
                'router-policy/channelRequestGate',
                { causationId: event.message.id },
                true,
                () => p.channelRequestGate!(mg, event),
                rethrow,
              )),
          logicalChannelRequestGate:
            p.logicalChannelRequestGate &&
            ((mg, event, mode) =>
              scope.call(
                'router-policy/logicalChannelRequestGate',
                { causationId: event.message.id },
                true,
                () => p.logicalChannelRequestGate!(mg, event, mode),
                rethrow,
              )),
        },
      });
    },
  };
}

export function composeRouterExtensions(contributions: readonly RouterExtensionContribution[]): RouterExtensions {
  const interceptors: RouterExtensions['interceptors'][number][] = [];
  const seenComponents = new Set<string>();
  const seenInterceptors = new Set<string>();

  for (const contribution of contributions) {
    if (seenComponents.has(contribution.componentId)) {
      throw new Error(`Duplicate router extension component: ${contribution.componentId}`);
    }
    seenComponents.add(contribution.componentId);

    for (const entry of contribution.interceptors ?? []) {
      const qualified = `${contribution.componentId}/${entry.name}`;
      if (!entry.name || seenInterceptors.has(qualified)) {
        throw new Error(`Duplicate or unnamed router interceptor: ${qualified}`);
      }
      seenInterceptors.add(qualified);
      if (typeof entry.intercept !== 'function') {
        throw new Error(`Router interceptor ${qualified} is not callable`);
      }
      const branches = entry.branches ?? DEFAULT_INTERCEPTOR_BRANCHES;
      if (branches.length === 0 || branches.some((branch) => !INTERCEPTOR_BRANCHES.includes(branch))) {
        throw new Error(`Router interceptor ${qualified} names unknown or no branches: [${branches.join(', ')}]`);
      }
      interceptors.push({ ...entry, branches: Object.freeze([...branches]), componentId: contribution.componentId });
    }
  }

  return Object.freeze({ interceptors: Object.freeze(interceptors) });
}

export const ROUTER_POLICY_NAMES: readonly RouterPolicyName[] = Object.freeze([
  'channelRequestGate',
  'logicalChannelRequestGate',
]);

export function composeRouterPolicies(contributions: readonly RouterPolicyContribution[]): Readonly<RouterPolicies> {
  const policies: RouterPolicies = {};
  const providerOf = new Map<RouterPolicyName, string>();
  const seenComponents = new Set<string>();

  for (const contribution of contributions) {
    if (seenComponents.has(contribution.componentId)) {
      throw new Error(`Duplicate router policy component: ${contribution.componentId}`);
    }
    seenComponents.add(contribution.componentId);
    for (const name of ROUTER_POLICY_NAMES) {
      const candidate = contribution.policies[name];
      if (candidate === undefined) continue;
      if (typeof candidate !== 'function') {
        throw new Error(`Router policy ${contribution.componentId}/${name} is not callable`);
      }
      const existing = providerOf.get(name);
      if (existing) {
        throw new Error(
          `Router policy ${name} is exclusive but was provided by both ${existing} and ${contribution.componentId}`,
        );
      }
      providerOf.set(name, contribution.componentId);
      (policies as Record<string, unknown>)[name] = candidate;
    }
  }

  return Object.freeze(policies);
}
