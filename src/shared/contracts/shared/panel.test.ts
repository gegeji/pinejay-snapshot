import { exampleCardKey, registerExampleCard } from '../__tests__/example-panel-card.js';
import { describe, expect, it } from 'vitest';

import {
  CORE_RAIL_SLOT_IDS,
  PANEL_COMPONENT_KEYS,
  PANEL_COMPONENT_SLOTS,
  panelContractVersion,
  PANEL_SLOT_SPECS,
  PANEL_SLOTS,
  comparePanelContributions,
  panelCompositionProblems,
  panelContributionProblems,
  panelModulesResponse,
  panelComponentOwner,
  panelModulePathRoot,
  slotShapeProblems,
  type PanelContribution,
} from './panel.js';

registerExampleCard();

const card: PanelContribution = {
  id: 'wiki.overview',
  extensionId: 'wiki',
  slot: 'overview.card',
  component: exampleCardKey,
  titleKey: 'wiki.title',
  order: 100,
  size: 'l12',
};
const page: PanelContribution = {
  id: 'wiki.page',
  extensionId: 'wiki',
  slot: 'page',
  component: 'wiki.page',
  titleKey: 'wiki.title',
  order: 100,
  route: { path: '/m/wiki', boardRoute: 'wiki' },
};
const context = {
  boardRoutes: [{ extensionId: 'wiki', name: 'wiki' }],
  isTitleKey: (key: string) => key.startsWith('wiki.'),
};
const raw = (value: Record<string, unknown>) => value as unknown as PanelContribution;

describe('panel contract', () => {
  it('gives every slot a spec and binds every component key to a known slot', () => {
    expect(Object.keys(PANEL_SLOT_SPECS).sort()).toEqual([...PANEL_SLOTS].sort());
    expect(Object.keys(PANEL_COMPONENT_SLOTS).sort()).toEqual([...PANEL_COMPONENT_KEYS].sort());
    for (const slot of Object.values(PANEL_COMPONENT_SLOTS)) expect(PANEL_SLOTS).toContain(slot);
  });

  it('accepts the wiki card and page', () => {
    expect(panelContributionProblems(card)).toEqual([]);
    expect(panelContributionProblems(page)).toEqual([]);
    expect(panelCompositionProblems([card, page], context)).toEqual([]);
  });

  it('rejects an unknown slot, an unknown component key and a key of another slot or extension', () => {
    expect(panelContributionProblems(raw({ ...card, slot: 'sidebar' })).join()).toContain('unknown slot sidebar');
    expect(panelContributionProblems(raw({ ...card, component: 'wiki.nope' })).join()).toContain(
      'unknown component key wiki.nope',
    );
    expect(panelContributionProblems(raw({ ...card, component: 'wiki.page' })).join()).toContain(
      'renders in page, not overview.card',
    );
    expect(panelContributionProblems({ ...card, extensionId: 'weather-alerts' }).join()).toContain(
      'does not belong to weather-alerts',
    );
  });

  it('holds each slot to its size and route spec', () => {
    expect(panelContributionProblems(raw({ ...card, size: undefined })).join()).toContain('needs a size');
    expect(panelContributionProblems(raw({ ...card, size: 'xl' })).join()).toContain('needs a size');
    expect(panelContributionProblems({ ...card, route: { path: '/wiki' } }).join()).toContain('takes no route');
    expect(panelContributionProblems({ ...page, size: 'l12' }).join()).toContain('takes no size');
    expect(panelContributionProblems(raw({ ...page, route: undefined })).join()).toContain('slot page needs a route');
    expect(panelContributionProblems({ ...page, route: { path: 'wiki', boardRoute: 'wiki' } }).join()).toContain(
      'is not a panel path',
    );
    expect(panelContributionProblems({ ...page, route: { path: '/m/wiki' } }).join()).toContain(
      'names the board route',
    );
    expect(panelContributionProblems({ ...card, order: 1.5 }).join()).toContain('integer');
    expect(panelContributionProblems({ ...card, id: 'Wiki Card' }).join()).toContain('invalid id');
  });

  it('rejects duplicate ids and paths, a page without its board route and an unknown title', () => {
    expect(panelCompositionProblems([card, { ...card }], context).join()).toContain('duplicate panel contribution id');
    expect(panelCompositionProblems([page, { ...page, id: 'wiki.page-2' }], context).join()).toContain(
      'duplicate panel page path /m/wiki',
    );
    expect(panelCompositionProblems([page], { ...context, boardRoutes: [] }).join()).toContain(
      'wiki registers no board route wiki',
    );
    expect(
      panelCompositionProblems([page], { ...context, boardRoutes: [{ extensionId: 'other', name: 'wiki' }] }).join(),
    ).toContain('registers no board route');
    expect(panelCompositionProblems([{ ...card, titleKey: 'missing.key' }], context).join()).toContain(
      'titleKey missing.key',
    );
  });

  describe('subtree pages, placement and links', () => {
    const tree: PanelContribution = { ...page, route: { path: '/m/wiki', boardRoute: 'wiki', subtree: true } };
    const nav: PanelContribution = {
      id: 'wiki.nav',
      extensionId: 'wiki',
      slot: 'nav.entry',
      component: 'wiki.nav-entry',
      titleKey: 'wiki.title',
      order: 100,
      route: { path: '/m/wiki/daily' },
      placement: { after: 'sessions' },
      links: [
        { path: '/m/wiki/daily', titleKey: 'wiki.title' },
        { path: '/m/wiki', titleKey: 'wiki.title' },
      ],
    };

    it('accepts a subtree page with a nav entry and links below it', () => {
      expect(panelContributionProblems(tree)).toEqual([]);
      expect(panelContributionProblems(nav)).toEqual([]);
      expect(panelCompositionProblems([tree, nav], context)).toEqual([]);
    });

    it('lists the core slots the panel has', () => {
      expect([...CORE_RAIL_SLOT_IDS]).toEqual([
        'overview',
        'ops',
        'sessions',
        'serverLogin',
        'development',
        'widgets',
        'other',
      ]);
    });

    it('takes subtree only on a page, and placement and links only on a nav entry', () => {
      expect(panelContributionProblems({ ...nav, route: { path: '/m/wiki', subtree: true } }).join()).toContain(
        'slot nav.entry takes no subtree route',
      );
      expect(panelContributionProblems(raw({ ...tree, route: { ...tree.route, subtree: false } })).join()).toContain(
        'subtree must be true',
      );
      expect(panelContributionProblems({ ...tree, placement: { after: 'ops' } }).join()).toContain(
        'slot page takes no placement',
      );
      expect(panelContributionProblems({ ...card, links: nav.links }).join()).toContain(
        'slot overview.card takes no links',
      );
    });

    it('rejects an unknown core slot and links outside the extension or not paths', () => {
      expect(panelContributionProblems(raw({ ...nav, placement: { after: 'chronicle' } })).join()).toContain(
        'placement.after chronicle is not a core slot',
      );
      expect(panelContributionProblems({ ...nav, links: [{ path: '/m/other/x', titleKey: 'a' }] }).join()).toContain(
        'link path /m/other/x must be /m/wiki or below it',
      );
      expect(panelContributionProblems({ ...nav, links: [{ path: 'daily', titleKey: 'a' }] }).join()).toContain(
        'link path daily is not a panel path',
      );
      expect(panelContributionProblems({ ...nav, links: [] }).join()).toContain('non-empty list');
    });

    it('rejects a page below a subtree page and an entry or link no page owns', () => {
      const inner = { ...page, id: 'wiki.inner', route: { path: '/m/wiki/inner', boardRoute: 'wiki' } };
      expect(panelCompositionProblems([tree, inner], context).join()).toContain(
        'panel page wiki.inner: /m/wiki/inner is below the subtree page wiki.page at /m/wiki',
      );
      expect(panelCompositionProblems([page, nav], context).join()).toContain(
        'wiki contributes no page at /m/wiki/daily',
      );
      expect(panelCompositionProblems([page, { ...nav, route: { path: '/m/wiki' } }], context).join()).toContain(
        'no page at link /m/wiki/daily',
      );
      expect(
        panelCompositionProblems(
          [tree, { ...nav, links: [{ path: '/m/wiki/x', titleKey: 'missing.key' }] }],
          context,
        ).join(),
      ).toContain('link titleKey missing.key is not a message without parameters');
    });

    it('keeps the core slots in the contract version', () => {
      expect(panelContractVersion()).toMatch(/^1\.[0-9a-f]{8}$/);
    });
  });

  it('keeps module pages under /m/<extension>, clear of core routes', () => {
    expect(panelModulePathRoot('wiki')).toBe('/m/wiki');
    expect(panelContributionProblems({ ...page, route: { path: '/m/wiki/daily', boardRoute: 'wiki' } })).toEqual([]);
    for (const path of ['/wiki', '/problems', '/login', '/settings/passkeys', '/m/wiki-x', '/m/other']) {
      expect(panelContributionProblems({ ...page, route: { path, boardRoute: 'wiki' } }).join(), path).toContain(
        'a page path must be /m/wiki or below it',
      );
    }
  });

  it('reads a component key as belonging to the extension before its first dot', () => {
    expect(panelComponentOwner('wiki.overview-card')).toBe('wiki');
    expect(panelComponentOwner('nodot')).toBe('');
    expect(panelContributionProblems({ ...card, extensionId: 'wiki.overview' }).join()).toContain(
      'does not belong to wiki.overview',
    );
  });

  it('shares the size and route rule with the architecture check', () => {
    const spec = PANEL_SLOT_SPECS['overview.card'];
    expect(slotShapeProblems('overview.card', spec, 'm6', false)).toEqual([]);
    expect(slotShapeProblems('overview.card', spec, undefined, true)).toEqual([
      { kind: 'size', message: 'slot overview.card needs a size of s3, m6, l12' },
      { kind: 'route', message: 'slot overview.card takes no route' },
    ]);
    expect(slotShapeProblems('page', PANEL_SLOT_SPECS.page, 's3', false)).toEqual([
      { kind: 'size', message: 'slot page takes no size' },
      { kind: 'route', message: 'slot page needs a route' },
    ]);
  });

  it('orders by order, then by id, independent of declaration order', () => {
    const entries = [
      { id: 'b', order: 2 },
      { id: 'c', order: 1 },
      { id: 'a', order: 2 },
      { id: 'B', order: 2 },
    ];
    expect([...entries].sort(comparePanelContributions).map((entry) => entry.id)).toEqual(['c', 'B', 'a', 'b']);
    expect(
      [...entries]
        .reverse()
        .sort(comparePanelContributions)
        .map((entry) => entry.id),
    ).toEqual(['c', 'B', 'a', 'b']);
  });

  it('groups the response by extension and carries the contract version', () => {
    const response = panelModulesResponse([card, page]);
    expect(response.contractVersion).toBe(panelContractVersion());
    expect(panelContractVersion()).toMatch(/^1\.[0-9a-f]{8}$/);
    expect(response.modules).toEqual([
      {
        id: 'wiki',
        contributions: [
          {
            id: 'wiki.overview',
            slot: 'overview.card',
            component: exampleCardKey,
            titleKey: 'wiki.title',
            order: 100,
            size: 'l12',
          },
          {
            id: 'wiki.page',
            slot: 'page',
            component: 'wiki.page',
            titleKey: 'wiki.title',
            order: 100,
            route: { path: '/m/wiki', boardRoute: 'wiki' },
          },
        ],
      },
    ]);
    expect(panelModulesResponse([]).modules).toEqual([]);
  });
});
