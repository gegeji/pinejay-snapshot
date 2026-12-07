/**
 * `addDeliveryActions`: system actions an agent asks the Host to perform.
 *
 * Merge rule: exclusive per action name. Delivery resolves an action by name,
 * so a name claimed twice fails startup. The registry is published once,
 * after every component and action passed, so a failed startup never leaves
 * a partial registry.
 *
 * Errors: a failing handler is recorded and rethrown; delivery treats it like
 * any other failed attempt of that message.
 */
import type { DeliveryActionContribution, DeliveryActionHandler } from '../../../shared/contracts/delivery-action.js';
import { replayOf } from '../../../shared/contracts/shared/hook-categories.js';
import { log } from '../../../shared/log.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { deliveryContext, rethrow } from '../extension-scope.js';

export function deliveryActionsApi(scope: ExtensionScope): ApiPart<'addDeliveryActions'> {
  return {
    addDeliveryActions: (value) => {
      scope.ownComponent(value.componentId);
      scope.store.deliveryActions.push({
        ...value,
        actions: value.actions.map((action) => ({
          ...action,
          replay: replayOf(action),
          handler: (content, session, context) =>
            scope.call(
              `delivery-action/${action.action}`,
              deliveryContext(context.messageId, session.id, session.agent_group_id),
              false,
              () => action.handler(content, session, context),
              rethrow,
            ),
        })),
      });
    },
  };
}

export interface DeliveryActionCatalogComponent {
  componentId: string;
  actions: readonly string[];
}

export interface DeliveryActionCatalog {
  actionCount: number;
  componentCount: number;
  components: readonly DeliveryActionCatalogComponent[];
}

let publishedHandlers: Map<string, DeliveryActionHandler> | null = null;
let publishedCatalog: DeliveryActionCatalog | null = null;
let disabledExtensions: readonly string[] = [];

function requirePublishedHandlers(): Map<string, DeliveryActionHandler> {
  if (!publishedHandlers) throw new Error('Delivery action registry is not published');
  return publishedHandlers;
}

export function publishDeliveryActionContributions(
  contributions: readonly DeliveryActionContribution[],
  disabled: readonly string[] = [],
): DeliveryActionCatalog {
  if (publishedHandlers) throw new Error('Delivery action registry is already published');

  const nextHandlers = new Map<string, DeliveryActionHandler>();
  const catalogComponents: DeliveryActionCatalogComponent[] = [];
  const seenComponents = new Set<string>();
  for (const contribution of contributions) {
    const { componentId } = contribution;
    if (!componentId) throw new Error('Delivery action component id must not be empty');
    if (seenComponents.has(componentId)) throw new Error(`Duplicate delivery action component: ${componentId}`);
    seenComponents.add(componentId);
    if (contribution.actions.length === 0) throw new Error(`Delivery action component has no actions: ${componentId}`);

    const actionNames: string[] = [];
    for (const definition of contribution.actions) {
      if (!definition.action) throw new Error(`Delivery action name must not be empty in component ${componentId}`);
      if (typeof definition.handler !== 'function') {
        throw new Error(`Delivery action ${definition.action} in component ${componentId} has no handler`);
      }
      if (nextHandlers.has(definition.action)) throw new Error(`Duplicate delivery action: ${definition.action}`);
      nextHandlers.set(definition.action, definition.handler);
      actionNames.push(definition.action);
    }
    catalogComponents.push(Object.freeze({ componentId, actions: Object.freeze(actionNames) }));
  }

  const catalog = Object.freeze({
    actionCount: nextHandlers.size,
    componentCount: catalogComponents.length,
    components: Object.freeze(catalogComponents),
  });
  publishedHandlers = nextHandlers;
  publishedCatalog = catalog;
  disabledExtensions = Object.freeze([...disabled]);
  return catalog;
}

export function assertDeliveryActionRegistryPublished(): void {
  requirePublishedHandlers();
}

export function resolveDeliveryAction(action: string): DeliveryActionHandler | undefined {
  const handler = requirePublishedHandlers().get(action);
  if (!handler && disabledExtensions.length > 0) {
    log.warn('System action dropped: no enabled extension handles it', {
      action,
      disabledExtensions,
    });
  }
  return handler;
}

export function getDeliveryActionCatalog(): DeliveryActionCatalog {
  if (!publishedCatalog) throw new Error('Delivery action registry is not published');
  return publishedCatalog;
}

export function _testOnly_resetDeliveryActionRegistry(): void {
  publishedHandlers = null;
  publishedCatalog = null;
  disabledExtensions = [];
}
