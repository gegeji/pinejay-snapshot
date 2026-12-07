import { useMessage } from '../i18n';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import ViewpointsPage from './ViewpointsPage';
import { useViewpoints } from '../hooks/useViewpoints';

afterEach(() => vi.restoreAllMocks());

function entry(over: Record<string, unknown>) {
  return {
    id: '',
    createdAt: '2026-06-01T00:00:00Z',
    question: '',
    viewpoint: '',
    language: 'zh',
    topic: '',
    source: { title: '', author: '', publication: '', url: '', location: '', date: '' },
    quote: '',
    tags: [],
    ...over,
  };
}

function stub(payload: unknown): void {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => payload,
  }) as unknown as typeof fetch;
}

function HookProbe() {
  const m = useMessage();
  const { data, refresh, error } = useViewpoints();
  return (
    <>
      <button type="button" onClick={() => void refresh()}>
        刷新
      </button>
      <output>{data?.entries[0]?.viewpoint ?? '空'}</output>
      {error ? <p role="alert">{m(error.message)}</p> : null}
    </>
  );
}

describe('ViewpointsPage group-by-article (2026-06-21)', () => {
  it('uses a Chinese topic label while filtering by the original path key', async () => {
    stub({
      generatedAt: '',
      total: 2,
      topics: [],
      readErrors: [],
      nextOffset: null,
      entries: [
        entry({ id: 'jp', topic: 'book/the-economist/japan-politics', viewpoint: '日本观点' }),
        entry({ id: 'other', topic: 'other/path', viewpoint: '其他观点' }),
      ],
    });
    render(
      <MemoryRouter>
        <ViewpointsPage />
      </MemoryRouter>,
    );
    const tab = await screen.findByRole('tab', { name: '日本政治 1' });
    expect(screen.queryByText('book/the-economist/japan-politics')).toBeNull();
    fireEvent.click(tab);
    expect(screen.getByText('日本观点')).toBeInTheDocument();
    expect(screen.queryByText('其他观点')).toBeNull();
  });

  it('writes the knowledge-and-learning section above the title', async () => {
    stub({ generatedAt: '', total: 1, topics: [], readErrors: [], nextOffset: null, entries: [entry({ id: 'a' })] });
    render(
      <MemoryRouter>
        <ViewpointsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('知识与学习')).toBeInTheDocument();
    expect(screen.queryByText('工具')).toBeNull();
  });
  it('keeps the last complete result when refreshed pages repeat a record', async () => {
    const original = entry({ id: 'saved', viewpoint: '完整旧记录' });
    const response = (entries: ReturnType<typeof entry>[], total: number, nextOffset: number | null) => ({
      ok: true,
      status: 200,
      json: async () => ({ entries, total, nextOffset, readErrors: [], topics: [] }),
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(response([original], 1, null))
      .mockResolvedValueOnce(response([entry({ id: 'repeat' })], 2, 1))
      .mockResolvedValueOnce(response([entry({ id: 'repeat' })], 2, null)) as unknown as typeof fetch;
    render(<HookProbe />);
    expect(await screen.findByText('完整旧记录')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('重复记录');
    expect(screen.getByText('完整旧记录')).toBeInTheDocument();
  });

  it('loads every archive page before rendering topic counts', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          generatedAt: '',
          total: 2,
          topics: [],
          readErrors: [],
          nextOffset: 1,
          entries: [
            entry({
              id: 'new',
              viewpoint: '较新的观点',
              source: { title: 'A', author: '', publication: '', url: '', location: '', date: '' },
            }),
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          generatedAt: '',
          total: 2,
          topics: [],
          readErrors: [],
          nextOffset: null,
          entries: [
            entry({
              id: 'old',
              viewpoint: '更早的观点',
              source: { title: 'B', author: '', publication: '', url: '', location: '', date: '' },
            }),
          ],
        }),
      }) as unknown as typeof fetch;
    render(
      <MemoryRouter>
        <ViewpointsPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('更早的观点')).toBeInTheDocument());
    expect(screen.getByText('较新的观点')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '其他话题 2' })).toBeInTheDocument();
  });

  it('groups viewpoints under their article header, source-less entries last', async () => {
    stub({
      generatedAt: '',
      total: 3,
      topics: [],
      readErrors: [],
      entries: [
        entry({
          id: 'a1',
          createdAt: '2026-06-10T00:00:00Z',
          question: '它的核心论点是什么？',
          viewpoint: '作者认为注意力是稀缺资源。',
          source: {
            title: '深度工作',
            author: 'Cal Newport',
            publication: '',
            url: 'https://example.com/dw',
            location: '',
            date: '',
          },
        }),
        entry({
          id: 'a2',
          createdAt: '2026-06-11T00:00:00Z',
          question: '你认同吗？',
          viewpoint: '部分认同。',
          source: {
            title: '深度工作',
            author: 'Cal Newport',
            publication: '',
            url: 'https://example.com/dw',
            location: '',
            date: '',
          },
        }),
        entry({
          id: 'b1',
          createdAt: '2026-06-09T00:00:00Z',
          question: '没有来源的想法',
          viewpoint: '随手记。',
          source: { title: '', author: '', publication: '', url: '', location: '', date: '' },
        }),
      ],
    });

    render(
      <MemoryRouter>
        <ViewpointsPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('link', { name: '深度工作' })).toBeInTheDocument());
    const articleLink = screen.getByRole('link', { name: '深度工作' });
    expect(articleLink).toHaveAttribute('target', '_blank');
    expect(articleLink.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(articleLink.querySelector('svg.lucide-external-link')).not.toBeNull();
    expect(articleLink.className).toContain('-mx-[8px]');
    expect(articleLink.closest('h2')?.parentElement?.parentElement?.className).toContain('gap-[16px]');
    const articleHeader = screen.getByRole('heading', { name: '深度工作' });
    const section = articleHeader.closest('section');
    expect(section).not.toBeNull();
    expect(within(section as HTMLElement).getByText('它的核心论点是什么？')).toBeInTheDocument();
    expect(within(section as HTMLElement).getByText('你认同吗？')).toBeInTheDocument();
    expect(within(section as HTMLElement).getByText('2 条')).toBeInTheDocument();

    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(['深度工作', '未标注来源']);

    expect(screen.getByRole('tab', { name: '全部 3' })).toBeInTheDocument();
  });

  it('filters by complete topic counts and switches article ordering', async () => {
    stub({
      generatedAt: '',
      total: 2,
      topics: [],
      readErrors: [],
      nextOffset: null,
      entries: [
        entry({
          id: 'new',
          topic: '学习',
          createdAt: '2026-06-11T00:00:00Z',
          viewpoint: '新观点',
          source: { title: '新文章', author: '', publication: '', url: '', location: '', date: '' },
        }),
        entry({
          id: 'old',
          topic: '工作',
          createdAt: '2026-06-01T00:00:00Z',
          viewpoint: '旧观点',
          source: { title: '旧文章', author: '', publication: '', url: '', location: '', date: '' },
        }),
      ],
    });
    render(
      <MemoryRouter>
        <ViewpointsPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole('tab', { name: '学习 1' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: '工作 1' }));
    expect(screen.getByText('旧观点')).toBeInTheDocument();
    expect(screen.queryByText('新观点')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '最新在前' }));
    expect(screen.getByRole('button', { name: '最早在前' })).toBeInTheDocument();
  });

  it('does not let a late page from an aborted read replace a newer refresh', async () => {
    let resolveOld!: (value: Response) => void;
    const old = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    globalThis.fetch = vi
      .fn()
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          generatedAt: '',
          total: 1,
          topics: [],
          readErrors: [],
          nextOffset: null,
          entries: [entry({ id: 'fresh', viewpoint: '新结果' })],
        }),
      }) as unknown as typeof fetch;
    render(<HookProbe />);
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(screen.getByText('新结果')).toBeInTheDocument());
    resolveOld({
      ok: true,
      status: 200,
      json: async () => ({
        generatedAt: '',
        total: 1,
        topics: [],
        readErrors: [],
        nextOffset: null,
        entries: [entry({ id: 'stale', viewpoint: '旧结果' })],
      }),
    } as Response);
    await Promise.resolve();
    expect(screen.queryByText('旧结果')).toBeNull();
  });
});
