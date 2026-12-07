import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DevelopmentPage, { DevelopmentDetailPage } from '../DevelopmentPage';
import { SessionProvider } from '../../lib/session-context';
import type { WorkItem, WorkItemListEntry } from '../../../../src/extensions/development/types';
import type { PlannedStage } from '../../../../src/extensions/development/stages';

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

const base: WorkItem = {
  id: 'X',
  title: 'x',
  kind: 'feature',
  status: 'ready',
  module: '智能体',
  purpose: '目的',
  impact: '影响',
  description: '描述',
  acceptance: [{ id: 'c1', text: '可以用', check: 'code', state: 'open' }],
  dependencies: [],
  sources: [],
  authorizedBy: 'owner',
  priority: 0,
  reason: null,
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-11-20T00:00:00Z',
  testPaths: [],
  revision: null,
  integratedRevision: null,
};

function entry(
  id: string,
  title: string,
  stage: PlannedStage,
  extra: Partial<WorkItemListEntry> = {},
): WorkItemListEntry {
  const status: WorkItem['status'] =
    stage === 'done'
      ? 'done'
      : stage === 'withdrawn'
        ? 'withdrawn'
        : stage === 'review'
          ? 'awaiting-verification'
          : 'ready';
  return {
    id,
    title,
    kind: 'feature',
    status,
    module: '智能体',
    impact: '影响',
    priority: 0,
    createdAt: '2026-11-20T00:00:00Z',
    updatedAt: '2026-11-20T00:00:00Z',
    stage,
    ...extra,
  };
}

const entries: WorkItemListEntry[] = [
  entry('ML', '智能体与对话重做', 'todo', { kind: 'mainline', status: 'ready' }),
  entry('MID', 'Soul 后台运行表加判断列', 'todo', { parent: 'ML', mainline: 'ML', updatedAt: '2026-11-25T00:00:00Z' }),
  entry('LEAF', '运行表按叫醒原因筛选', 'review', { parent: 'MID', mainline: 'ML', flags: ['sent-back'], sentBack: 1 }),
  entry('DONE', '侧栏按活跃程度分组', 'done', { parent: 'ML', mainline: 'ML' }),
  entry('GONE', '运行表加费用列', 'withdrawn', { parent: 'MID', mainline: 'ML' }),
  entry('OTHER', '史库核查', 'todo', { kind: 'mainline', status: 'ready' }),
];

function serve(detail?: WorkItem) {
  const posts: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const address = String(url);
    if (address.endsWith('/api/auth/session'))
      return Response.json({ configured: true, authenticated: true, provider: 'passkey', username: 'Owner' });
    if (init?.method === 'POST') {
      posts.push({ url: address, body: JSON.parse(String(init.body)) });
      return Response.json({ item: detail });
    }
    if (address.endsWith('/api/runtime-board/development')) return Response.json(entries);
    return Response.json({ item: detail, history: [], executions: [] });
  });
  return posts;
}

function renderList(status: string) {
  render(
    <MemoryRouter initialEntries={[`/development?view=list&status=${status}`]}>
      <DevelopmentPage />
    </MemoryRouter>,
  );
}

function renderDetail(id: string) {
  render(
    <MemoryRouter initialEntries={[`/development/${id}`]}>
      <SessionProvider>
        <Routes>
          <Route path="/development/:id" element={<DevelopmentDetailPage />} />
        </Routes>
      </SessionProvider>
    </MemoryRouter>,
  );
}

const rowIds = () =>
  [...document.querySelectorAll<HTMLElement>('tr[data-item-id]')].map((row) => [
    row.dataset.itemId,
    row.dataset.treeDepth,
  ]);

describe('development item tree list', () => {
  it('folds a mainline into one row and lists every open item below it, whatever their tab', async () => {
    serve();
    renderList('review');
    await screen.findByRole('link', { name: '智能体与对话重做' });
    expect(rowIds()).toEqual([['ML', '0']]);
    const mainline = document.querySelector('tr[data-item-id="ML"]') as HTMLElement;
    expect(mainline).toHaveTextContent('未关闭 2');
    const segments = [...mainline.querySelectorAll<HTMLElement>('[data-segment]')].map((s) => s.dataset.segment);
    expect(segments).toEqual(['done', 'review', 'todo', 'withdrawn']);
    const legend = [...mainline.querySelectorAll<HTMLElement>('[data-legend]')].map((s) => s.textContent);
    expect(legend).toEqual(['完成 1', '待验收 1', '待做 1', '撤回 1']);

    fireEvent.click(screen.getByRole('button', { name: '展开「智能体与对话重做」的子事项' }));
    expect(rowIds()).toEqual([
      ['ML', '0'],
      ['MID', '1'],
      ['LEAF', '2'],
    ]);
    const mid = document.querySelector('tr[data-item-id="MID"]') as HTMLElement;
    expect(mid).toHaveTextContent('待做');
    const leaf = document.querySelector('tr[data-item-id="LEAF"]') as HTMLElement;
    expect(leaf).toHaveTextContent('被打回 1 次');
    expect(leaf.querySelector('[data-tree-corner]')).toHaveAttribute('data-tree-corner', 'mid');
    expect(document.querySelector('[data-tree-closed="ML"]')).toHaveTextContent('已关闭 1 条');
    expect(document.querySelector('[data-tree-closed="ML"]')).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(document.querySelector('[data-tree-closed="ML"]') as HTMLElement);
    expect(rowIds()).toContainEqual(['DONE', '1']);
    expect(rowIds()).not.toContainEqual(['GONE', '2']);
  });

  it('puts mainlines before other items and shows each mainline once', async () => {
    serve();
    renderList('todo');
    await screen.findByRole('link', { name: '史库核查' });
    expect(rowIds().map(([id]) => id)).toEqual(['ML', 'OTHER']);
    expect(document.querySelector('[data-tree-section]')).toBeNull();
  });
});

describe('development item tree on a narrow screen', () => {
  it('folds and unfolds mainline cards', async () => {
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
    try {
      serve();
      renderList('review');
      const cards = () =>
        [...document.querySelectorAll<HTMLElement>('li[data-card-item-id]')].map((card) => card.dataset.cardItemId);
      fireEvent.click(await screen.findByRole('button', { name: '展开「智能体与对话重做」的子事项' }));
      expect(cards()).toEqual(['ML', 'MID', 'LEAF']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('development item tree detail', () => {
  const mid: WorkItem = { ...base, id: 'MID', title: 'Soul 后台运行表加判断列', parent: 'ML', mainline: 'ML' };

  it('shows the parent in the facts, the children as a tree, and moves the item', async () => {
    entries.push(entry('SLOT', '史库核对请求', 'todo', { parent: 'OTHER', mainline: 'OTHER' }));
    try {
      const posts = serve(mid);
      renderDetail('MID');
      const fact = (await screen.findByText('上层')).closest('[data-parent-fact]') as HTMLElement;
      expect(fact.closest('[data-facts]')).not.toBeNull();
      await waitFor(() => expect(within(fact).getByRole('link', { name: '智能体与对话重做' })).toBeInTheDocument());
      expect(screen.queryByText(/第 \d 层/)).not.toBeInTheDocument();

      const section = document.querySelector('[data-children]') as HTMLElement;
      expect(section.querySelector('[data-child-tree] [data-child-id="LEAF"] [data-tree-corner]')).not.toBeNull();
      expect([...section.querySelectorAll<HTMLElement>('[data-child-id]')].map((row) => row.dataset.childId)).toEqual([
        'LEAF',
      ]);
      fireEvent.click(section.querySelector('[data-tree-closed="MID"]') as HTMLElement);
      const gone = section.querySelector('[data-child-id="GONE"]') as HTMLElement;
      expect(within(gone).getByRole('link', { name: '运行表加费用列' })).toHaveClass('line-through');
      expect(gone).toHaveTextContent('撤回');

      const picker = fact.querySelector('[data-parent-picker]') as HTMLElement;
      await waitFor(() => expect(picker).not.toBeDisabled());
      fireEvent.click(picker);
      const listbox = await screen.findByRole('listbox');
      expect(within(listbox).queryByText('运行表按叫醒原因筛选')).not.toBeInTheDocument();
      expect(within(listbox).queryByText('智能体与对话重做')).not.toBeInTheDocument();
      const tooDeep = listbox.querySelector('[data-candidate="SLOT"]') as HTMLElement;
      expect(tooDeep).toBeDisabled();
      expect(tooDeep).toHaveTextContent('挂上去会超过 3 层');
      fireEvent.click(within(listbox).getByText('史库核查'));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0].url).toMatch(/\/development\/MID\/parent$/);
      expect(posts[0].body).toEqual({ parent: 'OTHER' });
    } finally {
      entries.pop();
    }
  });

  it('leaves out the children section when nothing hangs below and offers to add one in the header', async () => {
    const leaf: WorkItem = { ...base, id: 'LEAF', title: '运行表按叫醒原因筛选', parent: 'MID', mainline: 'ML' };
    serve(leaf);
    renderDetail('LEAF');
    await screen.findByText('上层');
    expect(document.querySelector('[data-children]')).toBeNull();
    expect(screen.queryByText('还没有子事项')).not.toBeInTheDocument();
  });

  it('blocks closing a mainline with open items and offers to withdraw them together', async () => {
    const mainline: WorkItem = { ...base, id: 'ML', kind: 'mainline', title: '智能体与对话重做', acceptance: [] };
    const posts = serve(mainline);
    renderDetail('ML');
    fireEvent.click(await screen.findByRole('button', { name: '关闭事项' }));
    expect(await screen.findByText('还有 2 个子事项没关')).toBeInTheDocument();
    const dialog = document.querySelector('[data-close-dialog="blocked"]') as HTMLElement;
    expect(dialog.querySelector('[data-close-list] [data-child-id]')).not.toBeNull();
    expect(dialog.querySelector('[data-close-list]')).toHaveClass('overflow-y-auto');
    expect([...dialog.querySelectorAll<HTMLElement>('[data-child-id]')].map((row) => row.dataset.childId)).toEqual([
      'MID',
      'LEAF',
    ]);
    expect(dialog.querySelector('[data-child-id="LEAF"] [data-tree-corner]')).not.toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '一并撤回并关闭' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].url).toMatch(/\/development\/ML\/close$/);
    expect(posts[0].body).toEqual({ children: 'withdraw' });
  });

  it('notes when every child is done and asks once before closing', async () => {
    const other: WorkItem = { ...base, id: 'OTHER', kind: 'mainline', title: '史库核查', acceptance: [] };
    entries.push(entry('OK', '核对请求详情改成单选回答', 'done', { parent: 'OTHER', mainline: 'OTHER' }));
    try {
      const posts = serve(other);
      renderDetail('OTHER');
      expect(await screen.findByText('子事项都完成了')).toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: '关闭事项' }));
      fireEvent.click(await screen.findByRole('button', { name: '关闭' }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0].body).toEqual({ children: 'keep' });
    } finally {
      entries.pop();
    }
  });
});
