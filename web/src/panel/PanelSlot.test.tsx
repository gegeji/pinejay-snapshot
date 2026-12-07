import { exampleCardKey, registerExampleCard } from '../../../src/shared/contracts/__tests__/example-panel-card.js';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { lazy } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PANEL_COMPONENT_KEYS, panelContractVersion } from '../../../src/shared/contracts/shared/panel';
import { useModules } from '../hooks/useModules';
import { contributionsFor, panelContractStale, parsePanelModules, type PanelModules } from './contributions';
import { PanelSlot, type PanelRegistry } from './PanelSlot';
import { PANEL_COMPONENT_REGISTRY } from './registry';

registerExampleCard();

const productionKeys = [...PANEL_COMPONENT_KEYS];
const realFetch = globalThis.fetch;
afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
});

const wikiCard = {
  id: 'wiki.overview',
  slot: 'overview.card',
  component: exampleCardKey,
  titleKey: 'wiki.title',
  order: 100,
  size: 'l12',
};

function modules(contributions: Record<string, unknown>[], contractVersion = panelContractVersion()): PanelModules {
  return parsePanelModules({ contractVersion, modules: [{ id: 'wiki', contributions }] }, () => {});
}

function cardRegistry(card: () => React.ReactNode, page: () => React.ReactNode = () => null): PanelRegistry {
  return { 'wiki.overview-card': card, 'wiki.page': page } as unknown as PanelRegistry;
}

describe('parsePanelModules', () => {
  it('keeps known contributions with their extension and skips the rest with a warning', () => {
    const warn = vi.fn();
    const parsed = parsePanelModules(
      {
        contractVersion: 'other',
        modules: [
          {
            id: 'wiki',
            contributions: [
              wikiCard,
              { ...wikiCard, id: 'wiki.future', component: 'wiki.future-card' },
              { ...wikiCard, id: 'wiki.sidebar', slot: 'sidebar' },
              { ...wikiCard, id: 'wiki.misplaced', slot: 'page' },
            ],
          },
          'not a module',
        ],
      },
      warn,
    );
    expect(parsed.contributions).toEqual([{ ...wikiCard, extensionId: 'wiki' }]);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(panelContractStale(parsed)).toBe(true);
    expect(panelContractStale(modules([wikiCard]))).toBe(false);
    expect(parsePanelModules(null)).toEqual({ contractVersion: null, contributions: [] });
  });

  it('drops a contribution that breaks its slot spec, keeping an unknown title', () => {
    const warn = vi.fn();
    const parsed = parsePanelModules(
      {
        modules: [
          {
            id: 'wiki',
            contributions: [
              { ...wikiCard, id: 'no-size', size: undefined },
              { ...wikiCard, id: 'bad-size', size: 'xl' },
              { ...wikiCard, id: 'with-route', route: { path: '/m/wiki' } },
              { ...wikiCard, id: 'bad-order', order: 'first' },
              { ...wikiCard, id: 'new-title', titleKey: 'wiki.newerTitle' },
            ],
          },
        ],
      },
      warn,
    );
    expect(parsed.contributions.map((entry) => entry.id)).toEqual(['new-title']);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls.map(([text]) => text).join('\n')).toContain('needs a size');
  });

  it('orders a slot by order, then id', () => {
    const parsed = modules([
      { ...wikiCard, id: 'b', order: 2 },
      { ...wikiCard, id: 'a', order: 2 },
      { ...wikiCard, id: 'c', order: 1 },
      {
        id: 'wiki.page',
        slot: 'page',
        component: 'wiki.page',
        titleKey: 'wiki.title',
        order: 0,
        route: { path: '/m/wiki', boardRoute: 'wiki' },
      },
    ]);
    expect(contributionsFor(parsed, 'overview.card').map((entry) => entry.id)).toEqual(['c', 'a', 'b']);
    expect(contributionsFor(parsed, 'page').map((entry) => entry.id)).toEqual(['wiki.page']);
  });
});

describe('PanelSlot', () => {
  it('renders nothing for a slot without contributions', () => {
    const { container } = render(
      <PanelSlot slot="overview.card" modules={modules([])} props={{}} registry={cardRegistry(() => 'card')} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('lays sized contributions on the 12-column grid in order, full width on narrow screens', () => {
    const { container } = render(
      <PanelSlot
        slot="overview.card"
        modules={modules([
          { ...wikiCard, id: 'second', order: 2, size: 's3' },
          { ...wikiCard, id: 'first', order: 1, size: 'm6' },
        ])}
        props={{}}
        registry={cardRegistry(() => 'card')}
      />,
    );
    const grid = container.querySelector('[data-panel-slot="overview.card"]');
    expect(grid).toHaveClass('grid', 'grid-cols-12');
    expect(grid?.className).not.toMatch(/dense|masonry/);
    const cells = [...container.querySelectorAll('[data-panel-contribution]')];
    expect(cells.map((cell) => cell.getAttribute('data-panel-contribution'))).toEqual(['first', 'second']);
    expect(cells[0]).toHaveClass('col-span-12', 'md:col-span-6', 'empty:hidden');
    expect(cells[1]).toHaveClass('col-span-12', 'md:col-span-3');
  });

  it('keeps a crashing contribution to its own cell', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Broken = () => {
      throw new Error('synthetic failure');
    };
    render(
      <>
        <PanelSlot
          slot="overview.card"
          modules={modules([{ ...wikiCard, id: 'healthy' }])}
          props={{}}
          registry={cardRegistry(() => 'healthy card')}
        />
        <PanelSlot
          slot="overview.card"
          modules={modules([{ ...wikiCard, id: 'broken' }])}
          props={{}}
          registry={cardRegistry(Broken)}
        />
      </>,
    );
    expect(screen.getByText('healthy card')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('主题百科暂时无法显示');
    expect(console.error).toHaveBeenCalledWith(
      'Panel contribution broken of wiki failed',
      expect.any(Error),
      expect.anything(),
    );
  });

  it('holds the cell with a skeleton sized by the contribution while its code loads', async () => {
    let resolve: (value: { default: () => string }) => void = () => {};
    const Lazy = lazy(() => new Promise<{ default: () => string }>((done) => (resolve = done)));
    render(
      <PanelSlot
        slot="overview.card"
        modules={modules([{ ...wikiCard, size: 's3' }])}
        props={{}}
        registry={cardRegistry(Lazy as unknown as () => string)}
      />,
    );
    const skeleton = screen.getByRole('status', { name: '正在加载主题百科' });
    expect(skeleton).toHaveClass('h-[112px]');
    await act(async () => resolve({ default: () => 'loaded card' }));
    expect(await screen.findByText('loaded card')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('PanelSlot for the pages that host module panels', () => {
  const groupPanel = {
    id: 'wiki.group',
    slot: 'group.panel',
    component: exampleCardKey,
    titleKey: 'wiki.title',
    order: 1,
    size: 'm6',
  };

  it('hands the agent group to a group.panel contribution', () => {
    const received = vi.fn();
    const registry = {
      'wiki.group-panel': (props: { agentGroupId: string }) => {
        received(props.agentGroupId);
        return <p>面板</p>;
      },
    } as unknown as PanelRegistry;
    const parsed = modules([{ ...groupPanel, component: exampleCardKey }], panelContractVersion());
    expect(parsed.contributions).toHaveLength(0);
    render(
      <PanelSlot
        slot="group.panel"
        modules={{
          contractVersion: null,
          contributions: [{ ...groupPanel, extensionId: 'wiki', component: 'wiki.group-panel' } as never],
        }}
        props={{ agentGroupId: 'g1' }}
        registry={registry}
      />,
    );
    expect(screen.getByText('面板')).toBeInTheDocument();
    expect(received).toHaveBeenCalledWith('g1');
  });

  it('renders nothing for group.panel and more.section without contributions', () => {
    const { container } = render(
      <>
        <PanelSlot slot="group.panel" modules={modules([wikiCard])} props={{ agentGroupId: 'g1' }} />
        <PanelSlot slot="more.section" modules={modules([wikiCard])} props={{}} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('the component registry', () => {
  it('has exactly one entry per component key', () => {
    expect(Object.keys(PANEL_COMPONENT_REGISTRY).sort()).toEqual([...productionKeys].sort());
  });
});

describe('useModules', () => {
  it('reads the modules endpoint and gives each slot its contributions', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        contractVersion: panelContractVersion(),
        modules: [{ id: 'wiki', contributions: [wikiCard] }],
      }),
    }) as unknown as typeof fetch;
    const { result } = renderHook(() => useModules());
    await waitFor(() => expect(result.current.forSlot('overview.card')).toHaveLength(1));
    expect(vi.mocked(globalThis.fetch).mock.calls[0]?.[0]).toBe('/api/runtime-board/modules');
    expect(result.current.forSlot('page')).toEqual([]);
    expect(result.current.stale).toBe(false);
  });

  it('leaves the panel with no contributions when the read fails', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 500, json: async () => ({}) }) as unknown as typeof fetch;
    const { result } = renderHook(() => useModules());
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.modules.contributions).toEqual([]);
    expect(result.current.forSlot('overview.card')).toEqual([]);
  });
});
