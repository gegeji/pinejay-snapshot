import { describe, expect, it } from 'vitest';

import type { ApprovalActionContribution, ApprovalHandler } from '../../../shared/contracts/approval-handler.js';
import { builtInHostRegistrations } from '../built-in-registrations.js';

import { buildApprovalActionTables } from './approval-actions.js';

const noop: ApprovalHandler = async () => undefined;

function contribution(componentId: string, actions: string[]): ApprovalActionContribution {
  return { componentId, actions: actions.map((action) => ({ action, handle: noop })) };
}

describe('buildApprovalActionTables', () => {
  it('builds the built-in table with every registered action', () => {
    const contributions = builtInHostRegistrations.approvalActions;
    const { handlers, catalog } = buildApprovalActionTables(contributions);
    const registered = contributions.flatMap((entry) => entry.actions.map((action) => action.action));
    expect([...handlers.keys()]).toEqual(registered);
    expect(catalog.actionCount).toBe(registered.length);
    expect(catalog.componentCount).toBe(contributions.length);
  });

  it('preserves each action’s handled values, defaulting to approve only when unset', () => {
    const { handledValues } = buildApprovalActionTables(builtInHostRegistrations.approvalActions);
    expect([...handledValues.get('nmem_governance_approval')!].sort()).toEqual(['approve', 'reject', 'revise']);
    expect([...handledValues.get('install_packages')!]).toEqual(['approve']);
  });

  it('keeps registration order in the catalog', () => {
    const { catalog } = buildApprovalActionTables([contribution('b', ['two', 'three']), contribution('a', ['one'])]);
    expect(catalog.components).toEqual([
      { componentId: 'b', actions: ['two', 'three'] },
      { componentId: 'a', actions: ['one'] },
    ]);
  });

  it('publishes nothing, so building twice is safe', () => {
    expect(() => {
      buildApprovalActionTables(builtInHostRegistrations.approvalActions);
      buildApprovalActionTables(builtInHostRegistrations.approvalActions);
    }).not.toThrow();
  });

  it('rejects a duplicate action across two components instead of letting the last writer win', () => {
    expect(() => buildApprovalActionTables([contribution('a', ['one']), contribution('b', ['one'])])).toThrow(
      /Duplicate approval action across components: one/,
    );
  });

  it('rejects a duplicate component', () => {
    expect(() => buildApprovalActionTables([contribution('a', ['one']), contribution('a', ['two'])])).toThrow(
      /Duplicate approval component: a/,
    );
  });

  it('rejects an empty component id', () => {
    expect(() => buildApprovalActionTables([contribution('', ['one'])])).toThrow(
      /Approval component id must not be empty/,
    );
  });

  it('rejects a component with no actions', () => {
    expect(() => buildApprovalActionTables([contribution('a', [])])).toThrow(
      /Approval component a contributes no actions/,
    );
  });

  it('rejects an empty action name', () => {
    expect(() => buildApprovalActionTables([contribution('a', [''])])).toThrow(
      /Approval action name must not be empty in a/,
    );
  });

  it('rejects a non-callable handler', () => {
    const broken = { componentId: 'a', actions: [{ action: 'one', handle: undefined as never }] };
    expect(() => buildApprovalActionTables([broken])).toThrow(/a\/one is not callable/);
  });

  it('rejects an action that declares no handled values', () => {
    const broken = { componentId: 'a', actions: [{ action: 'one', handle: noop, handledValues: [] }] };
    expect(() => buildApprovalActionTables([broken])).toThrow(/one declares no handled values/);
  });
});
