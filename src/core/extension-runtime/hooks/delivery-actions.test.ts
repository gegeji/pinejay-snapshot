import fs from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import type { DeliveryActionContribution } from '../../../shared/contracts/delivery-action.js';

async function freshRegistry(): Promise<typeof import('./delivery-actions.js')> {
  vi.resetModules();
  return import('./delivery-actions.js');
}

function contribution(componentId: string, actions: string[]): DeliveryActionContribution {
  return {
    componentId,
    actions: actions.map((action) => ({ action, handler: async () => undefined })),
  };
}

const CONTRIBUTION_IMPORTS = [
  ['feeds', () => import('../../../extensions/feeds/delivery-bridge.js')],
  ['audit', () => import('../../../extensions/audit/delivery-actions.js')],
  ['scheduling', () => import('../../../extensions/scheduling/delivery-actions.js')],
  ['agent-to-agent', () => import('../../../extensions/agent-to-agent/delivery-actions.js')],
  ['self-mod', () => import('../../../extensions/self-mod/delivery-actions.js')],
  ['retrospective', () => import('../../../extensions/retrospective/retired-write-approval.js')],
  ['nmem-governance', () => import('../../../extensions/nmem-governance/delivery-actions.js')],
  ['nmem-audit', () => import('../../../extensions/nmem-audit/delivery-actions.js')],
  ['hermes', () => import('../../../extensions/hermes/delivery-actions.js')],
  ['feedback', () => import('../../../extensions/feedback/delivery-actions.js')],
  ['cli', () => import('../../../extensions/cli/delivery-action.js')],
] as const;

describe('built-in delivery actions', () => {
  it('publishes the Host registrations and resolves every registered action', async () => {
    vi.resetModules();
    const { builtInHostRegistrations } = await import('../built-in-registrations.js');
    const registry = await import('./delivery-actions.js');
    const contributions = builtInHostRegistrations.deliveryActions;
    expect(contributions.filter((entry) => entry.componentId === 'feeds')).toHaveLength(1);
    expect(
      contributions
        .find((entry) => entry.componentId === 'module:scheduling')
        ?.actions.some((action) => action.action === 'schedule_task'),
    ).toBe(true);

    const catalog = registry.publishDeliveryActionContributions(contributions);
    const registered = contributions.flatMap((entry) => entry.actions.map((action) => action.action));
    expect(catalog.componentCount).toBe(contributions.length);
    expect(catalog.actionCount).toBe(registered.length);
    expect(registry.getDeliveryActionCatalog()).toBe(catalog);
    for (const action of registered) expect(registry.resolveDeliveryAction(action), action).toBeTypeOf('function');
  }, 60_000);

  it('uses component ids owned by the architecture declaration', async () => {
    const { builtInHostRegistrations } = await import('../built-in-registrations.js');
    const ownership = JSON.parse(fs.readFileSync('architecture/ownership.json', 'utf8')) as {
      components: Array<{ id: string }>;
    };
    const ownedIds = new Set(ownership.components.map((component) => component.id));
    expect(
      builtInHostRegistrations.deliveryActions
        .map((entry) => entry.componentId)
        .filter((componentId) => !ownedIds.has(componentId)),
    ).toEqual([]);
  });

  it('imports every contribution as data without changing host registries', async () => {
    vi.resetModules();
    const deliveryRegistry = await import('./delivery-actions.js');
    const approvalRegistry = await import('../../approvals/primitive.js');

    for (const [name, loadContribution] of CONTRIBUTION_IMPORTS) {
      expect(() => deliveryRegistry.getDeliveryActionCatalog(), name).toThrow('registry is not published');
      expect(approvalRegistry.isApprovalActionTablePublished(), name).toBe(false);

      await loadContribution();

      expect(() => deliveryRegistry.getDeliveryActionCatalog(), name).toThrow('registry is not published');
      expect(approvalRegistry.isApprovalActionTablePublished(), name).toBe(false);
    }
  });

  it('has no production source using the retired positional registration API', () => {
    const retiredNames = [
      ['register', 'Delivery', 'Action'].join(''),
      ['install', 'Legacy', 'Delivery', 'Action', 'Contribution'].join(''),
    ];
    const violations = (fs.readdirSync('src', { recursive: true }) as string[])
      .filter((relativePath) => relativePath.endsWith('.ts') && !/\.(?:test|spec)\.ts$/.test(relativePath))
      .flatMap((relativePath) => {
        const source = fs.readFileSync(`src/${relativePath}`, 'utf8');
        return retiredNames.some((name) => source.includes(name)) ? [`src/${relativePath}`] : [];
      });
    expect(violations).toEqual([]);
  });
});

describe('delivery action registry publication', () => {
  it('publishes a private resolver and deeply frozen catalog only after full validation', async () => {
    const registry = await freshRegistry();
    const catalog = registry.publishDeliveryActionContributions([
      contribution('feeds', ['write_feed_score']),
      contribution('cli', ['cli_request']),
    ]);

    expect(registry.resolveDeliveryAction('cli_request')).toBeTypeOf('function');
    expect(registry.resolveDeliveryAction('missing')).toBeUndefined();
    expect(registry.getDeliveryActionCatalog()).toBe(catalog);
    expect(catalog).toEqual({
      actionCount: 2,
      componentCount: 2,
      components: [
        { componentId: 'feeds', actions: ['write_feed_score'] },
        { componentId: 'cli', actions: ['cli_request'] },
      ],
    });
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.components)).toBe(true);
    expect(Object.isFrozen(catalog.components[0].actions)).toBe(true);
  });

  it('keeps registration order in the catalog', async () => {
    const registry = await freshRegistry();
    const catalog = registry.publishDeliveryActionContributions([
      contribution('cli', ['two', 'three']),
      contribution('feeds', ['one']),
    ]);
    expect(catalog.components.map((entry) => entry.componentId)).toEqual(['cli', 'feeds']);
    expect(catalog.components[0].actions).toEqual(['two', 'three']);
  });

  it('rejects duplicate actions without publishing a partial registry', async () => {
    const registry = await freshRegistry();
    expect(() =>
      registry.publishDeliveryActionContributions([contribution('feeds', ['same']), contribution('cli', ['same'])]),
    ).toThrow('Duplicate delivery action: same');
    expect(() => registry.resolveDeliveryAction('same')).toThrow('registry is not published');
    expect(() => registry.assertDeliveryActionRegistryPublished()).toThrow('registry is not published');
  });

  it('rejects a duplicate component', async () => {
    const registry = await freshRegistry();
    expect(() =>
      registry.publishDeliveryActionContributions([contribution('feeds', ['one']), contribution('feeds', ['two'])]),
    ).toThrow('Duplicate delivery action component: feeds');
    expect(() => registry.assertDeliveryActionRegistryPublished()).toThrow('registry is not published');
  });

  it('rejects an empty component id, a component with no actions and an empty action name', async () => {
    const registry = await freshRegistry();
    expect(() => registry.publishDeliveryActionContributions([contribution('', ['one'])])).toThrow(
      'Delivery action component id must not be empty',
    );
    expect(() => registry.publishDeliveryActionContributions([contribution('feeds', [])])).toThrow(
      'Delivery action component has no actions: feeds',
    );
    expect(() => registry.publishDeliveryActionContributions([contribution('feeds', [''])])).toThrow(
      'Delivery action name must not be empty in component feeds',
    );
    expect(() => registry.assertDeliveryActionRegistryPublished()).toThrow('registry is not published');
  });

  it('rejects an action without a handler', async () => {
    const registry = await freshRegistry();
    expect(() =>
      registry.publishDeliveryActionContributions([
        { componentId: 'feeds', actions: [{ action: 'one', handler: undefined as never }] },
      ]),
    ).toThrow('Delivery action one in component feeds has no handler');
  });

  it('cannot be published twice', async () => {
    const registry = await freshRegistry();
    registry.publishDeliveryActionContributions([contribution('feeds', ['write'])]);
    expect(() => registry.publishDeliveryActionContributions([contribution('feeds', ['write'])])).toThrow(
      'registry is already published',
    );
  });

  it('can be reset by tests and published again', async () => {
    const registry = await freshRegistry();
    registry.publishDeliveryActionContributions([contribution('feeds', ['write'])]);
    registry._testOnly_resetDeliveryActionRegistry();
    expect(() => registry.getDeliveryActionCatalog()).toThrow('registry is not published');
    registry.publishDeliveryActionContributions([contribution('cli', ['other'])]);
    expect(registry.resolveDeliveryAction('other')).toBeTypeOf('function');
  });

  it('refuses to start either delivery poll before publication', async () => {
    vi.resetModules();
    const delivery = await import('../../delivery/delivery.js');
    expect(() => delivery.startActiveDeliveryPoll()).toThrow('registry is not published');
    expect(() => delivery.startSweepDeliveryPoll()).toThrow('registry is not published');
  });

  it('names the disabled extensions when an unknown action arrives', async () => {
    const registry = await freshRegistry();
    const { log } = await import('../../../shared/log.js');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    registry.publishDeliveryActionContributions([contribution('feeds', ['write'])], ['email']);
    expect(registry.resolveDeliveryAction('emit_email_digest')).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('System action dropped: no enabled extension handles it', {
      action: 'emit_email_digest',
      disabledExtensions: ['email'],
    });
    warn.mockClear();
    expect(registry.resolveDeliveryAction('write')).toBeTypeOf('function');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not warn about an unknown action when nothing is disabled', async () => {
    const registry = await freshRegistry();
    const { log } = await import('../../../shared/log.js');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    registry.publishDeliveryActionContributions([contribution('feeds', ['write'])]);
    expect(registry.resolveDeliveryAction('missing')).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
