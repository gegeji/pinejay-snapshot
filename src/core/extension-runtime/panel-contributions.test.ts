import { exampleCardKey, registerExampleCard } from '../../shared/contracts/__tests__/example-panel-card.js';
import { describe, expect, it } from 'vitest';

import { defineHostExtension, type HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import type { PanelContributionInput } from '../../shared/contracts/shared/panel.js';
import { composeHostExtensions } from './compose.js';
import { builtInHostExtensions } from '../../extensions/index.js';

registerExampleCard();

const wikiRoute = {
  name: 'wiki',
  pathPrefix: '/api/runtime-board/wiki/',
  endpoints: [{ method: 'GET', path: '/api/runtime-board/wiki/*', access: 'read', purpose: 'Wiki reads.' }] as const,
  handle: async () => true,
};
const card: PanelContributionInput = {
  id: 'wiki.overview',
  slot: 'overview.card',
  component: exampleCardKey,
  titleKey: 'wiki.title',
  order: 100,
  size: 'l12',
};
const page: PanelContributionInput = {
  id: 'wiki.page',
  slot: 'page',
  component: 'wiki.page',
  titleKey: 'wiki.title',
  order: 100,
  route: { path: '/m/wiki', boardRoute: 'wiki' },
};

function compose(setup: (api: HostExtensionAPI<'board'>) => void) {
  return composeHostExtensions([defineHostExtension({ id: 'wiki', capabilities: ['board'], setup })], {
    recordEvent: () => 'event',
  });
}

defineHostExtension({
  id: 'typed-without-board',
  capabilities: ['messages'],
  setup(api) {
    // @ts-expect-error contributePanel needs the board capability
    void api.contributePanel;
  },
});
defineHostExtension({
  id: 'typed-without-capabilities',
  setup(api) {
    // @ts-expect-error contributePanel needs the board capability
    void api.contributePanel;
  },
});
defineHostExtension({
  id: 'typed-with-board',
  capabilities: ['board'],
  setup(api) {
    void api.contributePanel;
  },
});

describe('panel contributions in Host composition', () => {
  it('keeps contributions with their extension, whatever the order of the calls in setup', () => {
    const runtime = compose((api) => {
      api.contributePanel(page);
      api.contributePanel(card);
      api.registerBoardRoute(wikiRoute);
    });
    expect(runtime.panelContributions).toEqual([
      { ...page, extensionId: 'wiki' },
      { ...card, extensionId: 'wiki' },
    ]);
    expect(Object.isFrozen(runtime.panelContributions[0])).toBe(true);
    expect(Object.isFrozen(runtime.panelContributions[0].route)).toBe(true);
  });

  it('gives contributePanel only to an extension that declares board', () => {
    let seen: unknown = 'unset';
    composeHostExtensions(
      [
        defineHostExtension({
          id: 'wiki',
          setup(api) {
            seen = (api as unknown as { contributePanel?: unknown }).contributePanel;
          },
        }),
      ],
      { recordEvent: () => 'event' },
    );
    expect(seen).toBeUndefined();
  });

  it.each([
    ['an unknown slot', { ...card, slot: 'sidebar' }, 'unknown slot sidebar'],
    ['an unknown component key', { ...card, component: 'wiki.chart' }, 'unknown component key wiki.chart'],
    ['a size the slot does not take', { ...card, size: 'xl' }, 'needs a size'],
    ['a route on a card', { ...card, route: { path: '/wiki' } }, 'takes no route'],
    ['an unknown title', { ...card, titleKey: 'wiki.nope' }, 'titleKey wiki.nope'],
    ['a title with parameters', { ...card, titleKey: 'wiki.cite.paragraph' }, 'titleKey wiki.cite.paragraph'],
  ])('fails startup on %s', (_label, contribution, message) => {
    expect(() =>
      compose((api) => {
        api.registerBoardRoute(wikiRoute);
        api.contributePanel(contribution as PanelContributionInput);
      }),
    ).toThrow(message);
  });

  it('fails startup on a duplicate id', () => {
    expect(() =>
      compose((api) => {
        api.contributePanel(card);
        api.contributePanel({ ...card, order: 1 });
      }),
    ).toThrow('duplicate panel contribution id wiki.overview');
  });

  it('fails startup on duplicate page paths', () => {
    expect(() =>
      compose((api) => {
        api.registerBoardRoute(wikiRoute);
        api.contributePanel(page);
        api.contributePanel({ ...page, id: 'wiki.page-copy' });
      }),
    ).toThrow('duplicate panel page path /m/wiki');
  });

  it('fails startup on a page outside the extension path root', () => {
    expect(() =>
      compose((api) => {
        api.registerBoardRoute(wikiRoute);
        api.contributePanel({ ...page, route: { path: '/problems', boardRoute: 'wiki' } });
      }),
    ).toThrow('a page path must be /m/wiki or below it');
  });

  const navEntry = (route: { path: string; boardRoute?: string }) =>
    ({
      id: 'wiki.nav',
      slot: 'nav.entry',
      component: 'wiki.nav-icon',
      titleKey: 'wiki.title',
      order: 1,
      route,
    }) as unknown as PanelContributionInput;

  it('fails startup on a nav entry to a path no page of the extension has', () => {
    expect(() =>
      compose((api) => {
        api.registerBoardRoute(wikiRoute);
        api.contributePanel(page);
        api.contributePanel(navEntry({ path: '/m/wiki/missing' }));
      }),
    ).toThrow('wiki contributes no page at /m/wiki/missing');
  });

  it("fails startup on a nav entry to another extension's page", () => {
    const run = () =>
      composeHostExtensions(
        [
          defineHostExtension({
            id: 'wiki',
            capabilities: ['board'],
            setup(api) {
              api.registerBoardRoute(wikiRoute);
              api.contributePanel(page);
            },
          }),
          defineHostExtension({
            id: 'other',
            capabilities: ['board'],
            setup(api) {
              api.contributePanel({
                ...(navEntry({ path: '/m/wiki' }) as object),
                id: 'other.nav',
              } as PanelContributionInput);
            },
          }),
        ],
        { recordEvent: () => 'event' },
      );
    expect(run).toThrow('other contributes no page at /m/wiki');
  });

  it('fails startup on a link that names a board route', () => {
    expect(() =>
      compose((api) => {
        api.registerBoardRoute(wikiRoute);
        api.contributePanel(page);
        api.contributePanel(navEntry({ path: '/m/wiki', boardRoute: 'wiki' }));
      }),
    ).toThrow('a link names no board route');
  });

  it('fails startup on a page whose board route the extension does not register', () => {
    expect(() => compose((api) => api.contributePanel(page))).toThrow('wiki registers no board route wiki');
  });

  it('keeps a subtree page, the placement and the links of the chronicle contributions, frozen', () => {
    const runtime = composeHostExtensions(builtInHostExtensions);
    const chronicle = runtime.panelContributions.filter((entry) => entry.extensionId === 'chronicle');
    const chroniclePage = chronicle.find((entry) => entry.slot === 'page');
    const chronicleNav = chronicle.find((entry) => entry.slot === 'nav.entry');
    expect(chroniclePage?.route).toEqual({ path: '/m/chronicle', boardRoute: 'chronicle reads', subtree: true });
    expect(chronicleNav?.placement).toEqual({ after: 'sessions' });
    expect(chronicleNav?.links?.map((link) => link.path)).toEqual([
      '/m/chronicle/timeline',
      '/m/chronicle/chat',
      '/m/chronicle/voice',
      '/m/chronicle/entities',
      '/m/chronicle/search',
      '/m/chronicle/statements',
      '/m/chronicle/fragments',
      '/m/chronicle/drafts',
      '/m/chronicle/clarifications',
      '/m/chronicle/system-checks',
    ]);
    expect(chronicleNav?.links?.find((link) => link.path === '/m/chronicle/drafts')?.titleKey).toBe(
      'chronicleDrafts.titleNoBook',
    );
    expect(Object.isFrozen(chronicleNav?.placement)).toBe(true);
    expect(Object.isFrozen(chronicleNav?.links)).toBe(true);
    expect(Object.isFrozen(chronicleNav?.links?.[0])).toBe(true);
  });
});
