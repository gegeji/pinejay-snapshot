import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, afterEach } from 'vitest';
import EntityListPage from './EntityListPage';
import { webI18n } from '../../i18n';

afterEach(() => vi.unstubAllGlobals());

function page(rows: Array<Record<string, unknown>>, total: number, offset = 0) {
  return {
    sections: [
      { heading: 'Entities', table: { columns: rows[0] ? Object.keys(rows[0]) : [], rows } },
      {
        heading: 'Entity page',
        table: {
          columns: ['limit', 'offset', 'total', 'has_more'],
          rows: [{ limit: 50, offset, total, has_more: offset + rows.length < total ? 1 : 0 }],
        },
      },
      {
        heading: 'Entity types',
        table: {
          columns: ['type', 'count'],
          rows: [
            { type: 'all', count: total },
            { type: 'person', count: 61 },
            { type: 'place', count: 20 },
            { type: 'concept', count: 5 },
          ],
        },
      },
    ],
  };
}

describe('EntityListPage', () => {
  it('names the count columns once in the header and keeps row labels for the stacked layout only', async () => {
    await webI18n.changeLanguage('zh-CN');
    const rows = [
      {
        id: 2903,
        type: 'person',
        display_name: '二姑',
        aliases: '["阿姑"]',
        statement_count: 4,
        occurrence_count: 1,
        last_said_at: '2026-10-03',
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true, payload: page(rows, 1) }))),
    );
    render(
      <MemoryRouter>
        <EntityListPage />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', { name: '二姑' });
    expect(screen.getByRole('heading', { name: '实体' })).toBeInTheDocument();
    const row = link.parentElement!.parentElement!;
    expect(within(row).getByText('4')).toBeInTheDocument();
    expect(within(row).getByText('阿姑')).toBeInTheDocument();
    const labels = [within(row).getByText('陈述数'), within(row).getByText('参与的事')];
    for (const label of labels) expect(label).toHaveClass('md:hidden');
  });

  it('lists pending checks and the first record date, leaving the check cell empty at zero', async () => {
    await webI18n.changeLanguage('zh-CN');
    const base = { type: 'person', statement_count: 4, occurrence_count: 1, last_said_at: '2026-10-03' };
    const rows = [
      { ...base, id: 1, display_name: '有待核查', first_said_at: '2025-11-03', pending_check_count: 2 },
      { ...base, id: 2, display_name: '没有待核查', first_said_at: '2026-02-14', pending_check_count: 0 },
    ];
    const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify({ ok: true, payload: page(rows, 2) })));
    vi.stubGlobal('fetch', fetch);
    render(
      <MemoryRouter>
        <EntityListPage />
      </MemoryRouter>,
    );
    const first = (await screen.findByRole('link', { name: '有待核查' })).parentElement!.parentElement!;
    const second = screen.getByRole('link', { name: '没有待核查' }).parentElement!.parentElement!;
    expect(String(fetch.mock.calls[0][0])).toContain('with_checks=1');
    expect(screen.getByText('首次记录', { selector: 'span.w-\\[110px\\]' })).toBeInTheDocument();
    expect(within(first).getByText('待核查')).toHaveClass('md:hidden');
    expect(within(first).getByText('2')).toBeInTheDocument();
    const meta = within(first).getByText('待核查').parentElement!.parentElement!;
    expect(meta).toHaveClass('flex-wrap');
    for (const text of ['陈述数', '参与的事', '待核查']) {
      expect(within(first).getByText(text).parentElement).toHaveClass('whitespace-nowrap');
    }
    expect(within(first).getByText('2026-10-03')).toHaveClass('whitespace-nowrap');
    expect(within(first).getByText('2025-11-03')).toHaveClass('hidden', 'md:block');
    expect(within(second).queryByText('待核查')).toBeNull();
    expect(within(second).getByText('2026-02-14')).toBeInTheDocument();
    const dateless = { ...base, id: 3, display_name: '没有日期', first_said_at: null, last_said_at: null };
    fetch.mockImplementation(
      async (_url: string) => new Response(JSON.stringify({ ok: true, payload: page([dateless], 1) })),
    );
    cleanup();
    render(
      <MemoryRouter>
        <EntityListPage />
      </MemoryRouter>,
    );
    const row = (await screen.findByRole('link', { name: '没有日期' })).parentElement!.parentElement!;
    expect(within(row).getAllByText('—')).toHaveLength(2);
  });

  it('shows each type count on its tab and pages with the total', async () => {
    await webI18n.changeLanguage('zh-CN');
    const rows = (offset: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: offset + i + 1,
        type: 'person',
        display_name: `示例人物 ${offset + i + 1}`,
        statement_count: 1,
        occurrence_count: 0,
        last_said_at: null,
      }));
    const fetch = vi.fn(async (raw: string) => {
      const url = new URL(raw, 'http://panel.test');
      const offset = Number(url.searchParams.get('offset'));
      return new Response(JSON.stringify({ ok: true, payload: page(rows(offset, offset ? 36 : 50), 86, offset) }));
    });
    vi.stubGlobal('fetch', fetch);
    render(
      <MemoryRouter>
        <EntityListPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('第 1 至 50 条，共 86 条')).toBeInTheDocument();
    expect(screen.queryByText('未记录')).toBeNull();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    const tabs = screen.getByRole('tablist', { name: '实体类型' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['全部86', '人物61', '地点20', '组织0', '概念5', '事件0']);
    expect(String(fetch.mock.calls[0][0])).toContain('with_counts=1');
    expect(String(fetch.mock.calls[0][0])).toContain('limit=50');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('第 51 至 86 条，共 86 条')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled();
  });

  it('lists events under their own tab, named in the panel language and opening the event page', async () => {
    await webI18n.changeLanguage('zh-CN');
    const rows = [{ id: 7, type: 'occurrence', display_name: '示例聚会', statement_count: 3, occurrence_count: 3 }];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, payload: page(rows, 1) })));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter>
        <EntityListPage />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', { name: '示例聚会' });
    expect(link).toHaveAttribute('href', '/m/chronicle/occurrence/7');
    expect(screen.getByRole('tab', { name: /事件/ })).toBeInTheDocument();
    expect(String((fetchMock.mock.calls as unknown[][])[0][0])).toContain('include_occurrences=1');
    const row = link.parentElement!.parentElement!;
    expect(within(row).getByText('事件')).toBeInTheDocument();
    expect(within(row).queryByText('参与的事')).toBeNull();
  });

  it('lets the page scroll instead of squeezing the table', async () => {
    const rows = [{ id: 1, type: 'person', display_name: '示例人', statement_count: 1, occurrence_count: 0 }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true, payload: page(rows, 1) }))),
    );
    const { container } = render(
      <MemoryRouter>
        <EntityListPage />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: '示例人' });
    expect(container.querySelector('[data-entity-table]')!.parentElement!.className).toContain('[&>*]:shrink-0');
  });
});
