import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import FragmentsPage from './FragmentsPage';

afterEach(() => vi.restoreAllMocks());

function pageWithSentinel() {
  const rows = Array.from({ length: 26 }, (_, i) => ({
    id: i + 1,
    text_preview: `片段 ${i + 1}`,
    source_flags: i === 0 ? 'self,hearsay' : 'self',
    statement_status: i === 0 ? null : 'extracted',
    statement_count: 3,
    ungrouped_count: i === 1 ? 2 : 0,
    open_requests: i === 2 ? 1 : 0,
    conversation_date: '2026-09-14',
    created_at: '2026-09-14T13:41:00Z',
  }));
  return {
    columns: [
      'id',
      'text_preview',
      'source_flags',
      'statement_status',
      'conversation_date',
      'created_at',
      'statement_count',
      'ungrouped_count',
      'open_requests',
    ],
    rows,
  };
}

function stubFetch(payload: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, payload }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('FragmentsPage', () => {
  it('groups fragments by conversation day and pages with a sentinel row', async () => {
    const fetchMock = stubFetch(pageWithSentinel());
    render(
      <MemoryRouter>
        <FragmentsPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('第 1 页，第 1 至 25 段')).toBeInTheDocument());
    expect(screen.getByRole('heading', { name: '片段' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '2026-09-14 周一 的对话' })).toBeInTheDocument();
    expect(screen.getByText('「片段 1」')).toBeInTheDocument();
    expect(screen.queryByText('「片段 26」')).toBeNull();
    expect(screen.getAllByText('转述')).toHaveLength(1);
    expect(screen.getByText('待编纂')).toBeInTheDocument();
    expect(screen.getAllByText('已提取 3 条陈述')).toHaveLength(24);
    expect(screen.getByText('2 条未归到事件')).toBeInTheDocument();
    expect(screen.getByText('等你回答')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '查看' })[0]).toHaveAttribute('href', '/m/chronicle/fragment/1');
    const firstUrl = String(fetchMock.mock.calls[0][0]);
    expect(firstUrl).toContain('limit=26');
    expect(firstUrl).toContain('offset=0');
    expect(screen.queryByRole('button', { name: '上一页（更新的片段）' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '下一页（更早的片段）' }));

    await waitFor(() => expect(screen.getByText('第 2 页，第 26 至 50 段')).toBeInTheDocument());
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('offset=25');
    expect(screen.getByRole('button', { name: '上一页（更新的片段）' })).toBeInTheDocument();
  });

  it('closes a preview cut at the 150-character host limit with the truncated quote', async () => {
    const cut = '长'.repeat(150);
    stubFetch({
      columns: [],
      rows: [
        {
          id: 1,
          text_preview: cut,
          source_flags: 'self',
          statement_status: 'extracted',
          conversation_date: '2026-09-14',
        },
        {
          id: 2,
          text_preview: '短句',
          source_flags: 'self',
          statement_status: 'extracted',
          conversation_date: '2026-09-14',
        },
      ],
    });
    render(
      <MemoryRouter>
        <FragmentsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(`「${cut}……」`)).toBeInTheDocument();
    expect(screen.getByText('「短句」')).toBeInTheDocument();
  });

  it('sends checked source flags from the dropdown as a CSV', async () => {
    const fetchMock = stubFetch({ columns: [], rows: [] });
    render(
      <MemoryRouter>
        <FragmentsPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('没有符合条件的片段。')).toBeInTheDocument());

    const filter = screen.getByRole('button', { name: /来源/ });
    expect(filter).toHaveTextContent('全部');
    await userEvent.click(filter);
    await userEvent.click(screen.getByRole('checkbox', { name: '本人记录' }));
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('source-type=self'));

    await userEvent.click(screen.getByRole('checkbox', { name: '转述' }));
    await waitFor(() =>
      expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain(`source-type=${encodeURIComponent('self,hearsay')}`),
    );
    expect(filter).toHaveTextContent('本人记录、转述');
  });
});
