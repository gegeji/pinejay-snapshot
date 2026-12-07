/**
 * `addApprovalActions`: what an admin's approval runs.
 *
 * Merge rule: exclusive per action name. The approvals module looks the
 * action of a pending approval up by name, so two components claiming one
 * action fail startup instead of the later one silently winning. Components
 * and actions keep registration order, which only shapes the catalog.
 *
 * Errors: a failing handler is recorded as a gated failure and rethrown, so
 * the approver sees that the approval did not apply.
 */
import type { ApprovalActionContribution, ApprovalHandler } from '../../../shared/contracts/approval-handler.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { rethrow } from '../extension-scope.js';

export function approvalActionsApi(scope: ExtensionScope): ApiPart<'addApprovalActions'> {
  return {
    addApprovalActions: (value) => {
      scope.ownComponent(value.componentId);
      scope.store.approvalActions.push({
        ...value,
        actions: value.actions.map((action) => ({
          ...action,
          handle: (ctx) =>
            scope.call(
              `approval/${action.action}`,
              {
                causationId: typeof ctx.payload.approval_id === 'string' ? ctx.payload.approval_id : ctx.session.id,
                sessionId: ctx.session.id,
                agentGroupId: ctx.session.agent_group_id,
              },
              true,
              () => action.handle(ctx),
              rethrow,
            ),
        })),
      });
    },
  };
}

export interface ApprovalActionCatalog {
  actionCount: number;
  componentCount: number;
  components: readonly { componentId: string; actions: readonly string[] }[];
}

export function buildApprovalActionTables(contributions: readonly ApprovalActionContribution[]): {
  handlers: ReadonlyMap<string, ApprovalHandler>;
  handledValues: ReadonlyMap<string, ReadonlySet<string>>;
  catalog: ApprovalActionCatalog;
} {
  const handlers = new Map<string, ApprovalHandler>();
  const handledValues = new Map<string, ReadonlySet<string>>();
  const components: { componentId: string; actions: readonly string[] }[] = [];
  const seenComponents = new Set<string>();

  for (const contribution of contributions) {
    if (!contribution.componentId) throw new Error('Approval component id must not be empty');
    if (seenComponents.has(contribution.componentId)) {
      throw new Error(`Duplicate approval component: ${contribution.componentId}`);
    }
    seenComponents.add(contribution.componentId);
    if (contribution.actions.length === 0) {
      throw new Error(`Approval component ${contribution.componentId} contributes no actions`);
    }
    for (const action of contribution.actions) {
      if (!action.action) throw new Error(`Approval action name must not be empty in ${contribution.componentId}`);
      if (handlers.has(action.action)) {
        throw new Error(`Duplicate approval action across components: ${action.action}`);
      }
      if (typeof action.handle !== 'function') {
        throw new Error(`Approval handler ${contribution.componentId}/${action.action} is not callable`);
      }
      const values = action.handledValues ?? ['approve'];
      if (values.length === 0) {
        throw new Error(`Approval action ${action.action} declares no handled values`);
      }
      handlers.set(action.action, action.handle);
      handledValues.set(action.action, new Set(values));
    }
    components.push({
      componentId: contribution.componentId,
      actions: Object.freeze(contribution.actions.map((action) => action.action)),
    });
  }

  return {
    handlers,
    handledValues,
    catalog: Object.freeze({
      actionCount: handlers.size,
      componentCount: components.length,
      components: Object.freeze(components),
    }),
  };
}
