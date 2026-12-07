/**
 * `addResponseHandlers`: who answers a button or option the user picked.
 *
 * Merge rule: short-circuit in registration order. Each handler either claims
 * the answer and returns its disposition, or returns 'unclaimed' and the next
 * one is asked. An answer nobody claims is an error. The built-in handlers
 * claim disjoint rows (each looks up its own pending table by question id),
 * so their order decides nothing; the chain still runs in one fixed order.
 *
 * The core's own steps are not extensions: composeHostResponseChain appends them
 * after every extension handler, in this fixed order: the unknown-sender
 * approval card (`pending_sender_approvals`), the approval cards of every
 * feature's approval action (`pending_approvals`), then question cards
 * (`pending_questions`). A card an extension handler claims is never offered to
 * the core; one it leaves is claimed by exactly one core step, because each step
 * looks up its own pending table by question id (sender cards `nsa-…`, approvals
 * `appr-…`, channel cards the messaging group id, binding cards `b…`), so the
 * claims do not overlap and the order among them decides nothing.
 * Which extension handlers exist is the extensions' business (logical-channel-switch
 * registers the topic-binding and channel-registration cards); disabling one
 * leaves the core steps and their claims as they are.
 *
 * Errors: in a gating extension a failing handler is recorded as a gated
 * failure and rethrown, so the click is not taken as answered. Elsewhere it is
 * recorded and counts as 'unclaimed'. A failing core step is logged and
 * rethrown by the dispatcher.
 */
import type {
  ResponseDisposition,
  ResponseHandler,
  ResponseHandlerContribution,
  ResponsePayload,
} from '../../../shared/contracts/response-handler.js';
import { log } from '../../../shared/log.js';
import { handleApprovalsResponse } from '../../approvals/response-handler.js';
import { createInteractiveResponseHandler } from '../../interactive/response-handler.js';
import { handleSenderApprovalResponse } from '../../permissions/sender-approval-response.js';
import { delegatedCapabilities } from '../delegated-capabilities.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';

const GATING_EXTENSIONS: ReadonlySet<string> = new Set(['logical-channel-switch']);

export function responseHandlersApi(scope: ExtensionScope): ApiPart<'addResponseHandlers'> {
  const gate = GATING_EXTENSIONS.has(scope.id);
  return {
    addResponseHandlers: (value) => {
      scope.ownComponent(value.componentId);
      scope.store.responseHandlers.push({
        ...value,
        handlers: value.handlers.map((handler) => ({
          ...handler,
          handle: (payload) =>
            scope.call(
              `response/${handler.name}`,
              { causationId: payload.questionId },
              gate,
              () => handler.handle(payload),
              (error) => {
                if (gate) throw error;
                return 'unclaimed';
              },
            ),
        })),
      });
    },
  };
}

export interface ResponseHandlerChainEntry {
  componentId: string;
  name: string;
  handle: ResponseHandler;
}

export function composeResponseHandlerChain(
  contributions: readonly ResponseHandlerContribution[],
): readonly ResponseHandlerChainEntry[] {
  const chain: ResponseHandlerChainEntry[] = [];
  const seenComponents = new Set<string>();
  for (const contribution of contributions) {
    if (seenComponents.has(contribution.componentId)) {
      throw new Error(`Duplicate response handler component: ${contribution.componentId}`);
    }
    seenComponents.add(contribution.componentId);
    const names = new Set<string>();
    for (const handler of contribution.handlers) {
      if (!handler.name) throw new Error(`Response handler in ${contribution.componentId} has no name`);
      if (names.has(handler.name)) {
        throw new Error(`Duplicate response handler: ${contribution.componentId}/${handler.name}`);
      }
      names.add(handler.name);
      if (typeof handler.handle !== 'function') {
        throw new Error(`Response handler ${contribution.componentId}/${handler.name} is not callable`);
      }
      chain.push(Object.freeze({ componentId: contribution.componentId, name: handler.name, handle: handler.handle }));
    }
  }
  return Object.freeze(chain);
}

function coreResponseSteps(): readonly ResponseHandlerChainEntry[] {
  return [
    Object.freeze({ componentId: 'core:permissions', name: 'sender-approval', handle: handleSenderApprovalResponse }),
    Object.freeze({ componentId: 'core:approvals', name: 'approvals', handle: handleApprovalsResponse }),
    Object.freeze({
      componentId: 'core:interactive',
      name: 'interactive',
      handle: createInteractiveResponseHandler((...args) => delegatedCapabilities.agent.notify(...args)),
    }),
  ];
}

export function composeHostResponseChain(
  contributions: readonly ResponseHandlerContribution[],
): readonly ResponseHandlerChainEntry[] {
  return Object.freeze([...composeResponseHandlerChain(contributions), ...coreResponseSteps()]);
}

export function createResponseDispatcher(
  chain: readonly ResponseHandlerChainEntry[],
): (payload: ResponsePayload) => Promise<Exclude<ResponseDisposition, 'unclaimed'>> {
  return async (payload) => {
    for (const entry of chain) {
      try {
        const disposition = await entry.handle(payload);
        if (disposition !== 'unclaimed') return disposition;
      } catch (err) {
        log.error('Response handler threw', {
          questionId: payload.questionId,
          handler: `${entry.componentId}/${entry.name}`,
          err,
        });
        throw err;
      }
    }
    log.warn('Unclaimed response', { questionId: payload.questionId, value: payload.value });
    throw new Error(`No response handler claimed question ${payload.questionId}`);
  };
}
