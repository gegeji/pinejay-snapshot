import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DevelopmentPage, { DevelopmentDetailPage } from '../../DevelopmentPage';
import { SessionProvider } from '../../../lib/session-context';
import type { GroupRow, GroupedView } from '../../../../../src/extensions/development/groups';
import type { PlannedStage } from '../../../../../src/extensions/development/stages';
import type { WorkItem, WorkItemListEntry } from '../../../../../src/extensions/development/types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

const stamp = '2026-11-20T00:00:00Z';
const entry = (
  id: string,
  parent: string | undefined,
  stage: PlannedStage,
  extra: Partial<WorkItemListEntry> = {},
): WorkItemListEntry => ({
  id,
  title: `事项 ${id}`,
  kind: parent ? 'feature' : 'mainline',
  status: stage === 'done' ? 'done' : 'ready',
  module: '面板',
  impact: '影响',
  priority: 0,
  createdAt: stamp,
  updatedAt: stamp,
  stage,
  ...(parent ? { parent, mainline: 'ML' } : {}),
  ...extra,
});

const entries: WorkItemListEntry[] = [
  entry('ML', undefined, 'todo', { rank: 1 }),
  entry('A', 'ML', 'todo'),
  entry('A1', 'A', 'todo'),
  entry('B', 'ML', 'done'),
  entry('B1', 'B', 'todo'),
  entry('C', 'ML', 'done'),
];

const groupRow = (item: WorkItemListEntry): GroupRow => ({
  id: item.id,
  title: item.title,
  kind: item.kind,
  status: item.status,
  stage: item.stage,
  module: item.module,
  impact: item.impact,
  moduleKey: null,
  affectsSystem: false,
  verdict: null,
  duplicateOf: null,
  candidate: false,
  pause: null,
  waits: [],
  createdAt: item.createdAt,
  ageDays: 1,
});

const grouped: GroupedView = {
  mainlines: [
    {
      kind: 'mainline',
      id: 'ML',
      title: '事项 ML',
      rank: 1,
      progress: 'in-progress',
      next: null,
      rows: entries.filter((item) => item.parent && item.status !== 'done').map(groupRow),
    },
  ],
  modules: [],
  total: 3,
};

const detail = (id: string): WorkItem => {
  const listed = entries.find((item) => item.id === id)!;
  return {
    ...listed,
    purpose: '目的',
    description: '描述',
    acceptance: [],
    dependencies: [],
    sources: [],
    authorizedBy: 'owner',
    reason: null,
    testPaths: [],
    revision: null,
    integratedRevision: null,
  } as WorkItem;
};

function serve() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const address = String(url);
    if (address.endsWith('/api/auth/session'))
      return Response.json({ configured: true, authenticated: true, provider: 'passkey', username: 'Owner' });
    if (address.endsWith('/api/runtime-board/development')) return Response.json(entries);
    if (address.includes('/development/groups')) return Response.json(grouped);
    if (address.includes('/handbook')) return Response.json({ sections: [], chapters: [] });
    return Response.json({ item: detail('ML'), history: [], executions: [] });
  });
}

const narrowScreen = () =>
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query.includes('max-width'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );

function page(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider>
        <Routes>
          <Route path="/development" element={<DevelopmentPage />} />
          <Route path="/development/:id" element={<DevelopmentDetailPage />} />
        </Routes>
      </SessionProvider>
    </MemoryRouter>,
  );
}

async function openList() {
  page('/development?view=list&status=todo');
  fireEvent.click(await screen.findByRole('button', { name: '展开「事项 ML」的子事项' }));
  return document.querySelector('table') as HTMLElement;
}

interface TreeView {
  name: string;
  file: string;
  open: () => Promise<HTMLElement>;
}

export const TREE_VIEWS: TreeView[] = [
  { name: 'list table', file: 'TreeList.tsx', open: openList },
  {
    name: 'list cards',
    file: 'TreeList.tsx',
    open: async () => {
      narrowScreen();
      page('/development?view=list&status=todo');
      fireEvent.click(await screen.findByRole('button', { name: '展开「事项 ML」的子事项' }));
      return document.querySelector('[data-development-cards]') as HTMLElement;
    },
  },
  {
    name: 'grouped left column',
    file: 'GroupsView.tsx',
    open: async () => {
      page('/development');
      await screen.findAllByText('事项 A1');
      return document.querySelector('[data-mainline-group="ML"]') as HTMLElement;
    },
  },
  {
    name: 'grouped sub-item table',
    file: 'GroupsView.tsx',
    open: async () => {
      page('/development');
      await screen.findAllByText('事项 A1');
      return document.querySelector('[data-development-pane="ML"] [data-sub-items]') as HTMLElement;
    },
  },
  {
    name: 'detail children',
    file: 'ItemTree.tsx',
    open: async () => {
      page('/development/ML');
      await screen.findByText('事项 A1');
      return document.querySelector('[data-children]') as HTMLElement;
    },
  },
  {
    name: 'close dialog',
    file: 'ItemTree.tsx',
    open: async () => {
      page('/development/ML');
      fireEvent.click(await screen.findByRole('button', { name: '关闭事项' }));
      await waitFor(() => expect(document.querySelector('[data-close-list]')).not.toBeNull());
      return document.querySelector('[data-close-list]') as HTMLElement;
    },
  },
];

const cellsOf = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('[data-tree-cell]')].map((cell) => ({
    key: cell.dataset.treeCell!,
    depth: Number(cell.dataset.treeDepth),
    cell,
  }));

describe('every view that shows parent and child items draws the same tree', () => {
  const depths = new Map<string, Map<string, number>>();

  it.each(TREE_VIEWS.map((view) => [view.name, view] as const))('%s', async (_, view) => {
    serve();
    const root = await view.open();
    expect(root).not.toBeNull();
    const cells = cellsOf(root);
    expect(cells.map((cell) => cell.key)).toEqual(expect.arrayContaining(['A', 'A1', 'B', 'B1']));
    for (const { depth, cell } of cells) {
      if (depth === 0) continue;
      expect(cell.querySelector(':scope > [data-tree-corner]')).not.toBeNull();
      expect(cell.querySelectorAll(':scope > [data-tree-rail]')).toHaveLength(depth - 1);
    }
    depths.set(view.name, new Map(cells.map((cell) => [cell.key, cell.depth])));
  });

  it('puts each item at the same depth in every view', () => {
    expect(depths.size).toBe(TREE_VIEWS.length);
    for (const key of ['A', 'A1', 'B', 'B1'])
      expect(new Set([...depths.values()].map((map) => map.get(key)))).toEqual(new Set([key.length]));
  });
});

const sources = import.meta.glob(['../*.tsx', '../../DevelopmentPage.tsx', '!../*.test.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('tree drawing stays in one place', () => {
  it('lets only registered views draw tree rows', () => {
    const drawing = Object.entries(sources)
      .filter(([, source]) => source.includes('<TreeCell'))
      .map(([path]) => path.split('/').at(-1));
    expect(new Set(drawing)).toEqual(new Set(TREE_VIEWS.map((view) => view.file)));
  });

  it('keeps tree building and depth indentation out of the views', () => {
    for (const [path, source] of Object.entries(sources)) {
      expect(source, path).not.toMatch(/\bdepth\s*\*/);
      expect(source, path).not.toMatch(/(?<![.\w])(childrenIndex|descendantsOf)\(/);
      expect(source, path).not.toMatch(/paddingLeft:\s*[^,}]*depth/);
    }
  });
});
