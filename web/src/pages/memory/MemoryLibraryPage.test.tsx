import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { memoryCopyResources } from '../../../../src/shared/i18n/memory-settings-copy';
import { productErrorResources } from '../../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import type { MemoryView, NmemEnvelope } from './types';

const { mockUseFetchJson } = vi.hoisted(() => ({ mockUseFetchJson: vi.fn() }));
vi.mock('../../hooks/useFetchJson', () => ({ useFetchJson: mockUseFetchJson }));

import MemoryLibraryPage from './MemoryLibraryPage';
import { webI18n } from '../../i18n';

function memory(over: Partial<MemoryView> = {}): MemoryView {
  return {
    id: 'mem-1',
    title: '标题一',
    content: '正文一',
    source: null,
    state: 'active',
    importance: 3,
    confidence: 0.8,
    labels: [],
    unitType: null,
    spaceId: null,
    sourceThread: null,
    createdAt: null,
    updatedAt: null,
    eventTime: null,
    metadata: {},
    ...over,
  };
}

function envelope(over: Partial<NmemEnvelope<MemoryView[]>> = {}): NmemEnvelope<MemoryView[]> {
  return {
    ok: true,
    data: [memory()],
    page: { nextCursor: null, total: 1, hasMore: false },
    service: { online: true, degraded: false, checkedAt: '2026-07-15T00:00:00Z' },
    ...over,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <MemoryLibraryPage />
    </MemoryRouter>,
  );
}

function mockData(data: NmemEnvelope<MemoryView[]>) {
  mockUseFetchJson.mockImplementation((dataUrl: string) => ({
    data,
    dataUrl,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await act(() => webI18n.changeLanguage('zh-CN'));
});

describe('MemoryLibraryPage listUrl / filters', () => {
  it('lists each memory as a two-line card on a narrow screen', () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      mockData(
        envelope({ data: [memory({ unitType: 'decision', spaceId: 'team', createdAt: '2026-10-27T08:00:00Z' })] }),
      );
      renderPage();
      expect(screen.getByRole('link', { name: '标题一' })).toBeInTheDocument();
      expect(screen.getByText(/^决定，team，10-2[67]$/)).toBeInTheDocument();
      expect(screen.queryByText('重要性')).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  beforeEach(() => {
    mockData(envelope());
  });

  it('requests the list with only a limit by default', () => {
    renderPage();
    expect(mockUseFetchJson).toHaveBeenCalledWith('/api/nmem/memories?limit=50&state=active', { reset: true });
  });

  it('folds a filter into the query string and drops it again once cleared', () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'archived' } });
    expect(mockUseFetchJson).toHaveBeenCalledWith('/api/nmem/memories?limit=50&state=archived', { reset: true });

    fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'active' } });
    expect(mockUseFetchJson).toHaveBeenCalledWith('/api/nmem/memories?limit=50&state=active', { reset: true });
  });

  it('renders the approved table columns without confidence or summary content', () => {
    renderPage();
    expect(screen.getByRole('link', { name: '标题一' })).toBeInTheDocument();
    expect(screen.getByText('重要性')).toBeInTheDocument();
    expect(screen.queryByText('3 / 0.8')).toBeNull();
    expect(screen.getAllByText('默认空间').length).toBeGreaterThan(0);
  });

  it('shows the empty-state copy when the page has no memories', () => {
    mockData(envelope({ data: [] }));
    renderPage();
    expect(screen.getByText('当前条件下没有记忆。')).toBeInTheDocument();
  });

  it('keeps a degraded response renderable without a stats card', () => {
    mockData(envelope({ service: { online: false, degraded: true, checkedAt: '2026-07-15T00:00:00Z' } }));
    renderPage();
    expect(screen.queryByText('全库总数')).toBeNull();
  });

  it('keeps both context and fact rows in the background-facts tab', () => {
    mockData(
      envelope({
        data: [
          memory({ id: 'context', title: '上下文', unitType: 'context' }),
          memory({ id: 'fact', title: '事实', unitType: 'fact' }),
        ],
      }),
    );
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /背景事实/ }));
    expect(screen.getByRole('link', { name: '上下文' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '事实' })).toBeInTheDocument();
  });
});

describe('MemoryLibraryPage deep search', () => {
  beforeEach(() => {
    mockData(envelope());
  });

  it('POSTs the trimmed query and swaps the list view for the search result', async () => {
    const searchResponse = envelope({ data: [memory({ id: 'mem-2', title: '搜索命中' })] });
    const fetchMock = vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: async () => searchResponse } as Response),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPage();
    fireEvent.change(screen.getByPlaceholderText('按含义搜索记忆…'), { target: { value: '  找一下上周的会议纪要  ' } });
    fireEvent.click(screen.getByRole('button', { name: '检索' }));

    await waitFor(() => expect(screen.getByRole('link', { name: '搜索命中' })).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: '标题一' })).toBeNull();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/nmem/memories/search',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          query: '找一下上周的会议纪要',
          limit: 50,
          mode: 'deep',
          spaceId: null,
          unitType: null,
        }),
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(screen.getByRole('link', { name: '标题一' })).toBeInTheDocument();
  });

  it('does not search on an empty/whitespace-only query — clears any stale result instead', () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('按含义搜索记忆…'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: '检索' }));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: '标题一' })).toBeInTheDocument();
  });

  it('surfaces a failed search as an inline error without touching the last-good list', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response),
    ) as unknown as typeof fetch;
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('按含义搜索记忆…'), { target: { value: '坏请求' } });
    fireEvent.click(screen.getByRole('button', { name: '检索' }));

    expect(await screen.findByText('请求失败（HTTP 500）。')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '标题一' })).toBeInTheDocument();
  });

  it('rejects a late response after the query is edited and restores the search button', async () => {
    let finish!: (value: Response) => void;
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    renderPage();
    const input = screen.getByPlaceholderText('按含义搜索记忆…');
    fireEvent.change(input, { target: { value: '旧查询' } });
    fireEvent.click(screen.getByRole('button', { name: '检索' }));
    expect(screen.getByRole('button', { name: '检索中…' })).toBeDisabled();
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByRole('button', { name: '检索' })).toBeEnabled();
    await act(async () =>
      finish({ ok: true, json: async () => envelope({ data: [memory({ title: '迟到的结果' })] }) } as Response),
    );
    expect(screen.queryByRole('link', { name: '迟到的结果' })).toBeNull();
  });
});

describe('MemoryLibraryPage paging and request identity', () => {
  function mockPages(pages: Record<string, NmemEnvelope<MemoryView[]>>, totals: Record<string, number> = {}) {
    mockUseFetchJson.mockImplementation((dataUrl: string) => {
      const params = new URL(dataUrl, 'http://localhost').searchParams;
      const data =
        params.get('limit') === '1'
          ? envelope({
              data: [],
              page: { total: totals[params.get('unitType') ?? ''] ?? 0, hasMore: false, nextCursor: null },
            })
          : (pages[params.get('cursor') ?? ''] ?? envelope({ data: [] }));
      return { data, dataUrl, loading: false, error: null, refresh: vi.fn() };
    });
  }
  const batch = (prefix: string, n: number, unitType: string) =>
    Array.from({ length: n }, (_, index) => memory({ id: `${prefix}${index}`, title: `${prefix}${index}`, unitType }));

  it('subtracts every displayed page and keeps the footer inside the table frame', () => {
    mockPages(
      {
        '': envelope({ data: batch('first', 50, 'procedure'), page: { total: 90, hasMore: true, nextCursor: 'next' } }),
        next: envelope({
          data: batch('second', 20, 'procedure'),
          page: { total: 90, hasMore: true, nextCursor: 'last' },
        }),
      },
      { '': 90, procedure: 90 },
    );
    const { container } = renderPage();
    fireEvent.click(screen.getByRole('button', { name: '显示更早的记忆（剩余 40 条）' }));
    const footer = screen.getByRole('button', { name: '显示更早的记忆（剩余 20 条）' });
    expect(container.querySelector('[data-memory-library-table]')).toContainElement(footer);
    expect(screen.getByRole('link', { name: 'second0' })).toBeInTheDocument();
  });

  it('passes empty background batches and exposes buffered records after the upstream stream ends', async () => {
    mockPages(
      {
        '': envelope({
          data: batch('other', 50, 'procedure'),
          page: { total: 150, hasMore: true, nextCursor: 'middle' },
        }),
        middle: envelope({
          data: batch('context', 45, 'context'),
          page: { total: 150, hasMore: true, nextCursor: 'last' },
        }),
        last: envelope({ data: batch('fact', 10, 'fact'), page: { total: 150, hasMore: false, nextCursor: null } }),
      },
      { '': 150, context: 45, fact: 10 },
    );
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '背景事实 55' }));
    expect(await screen.findByRole('link', { name: 'fact4' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'fact5' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '显示更早的记忆（剩余 5 条）' }));
    expect(screen.getByRole('link', { name: 'fact9' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /显示更早/ })).toBeNull();
    expect(screen.getByRole('button', { name: '全部 150' })).toBeInTheDocument();
  });

  it('does not render or advance a retained page from another state', () => {
    const oldUrl = '/api/nmem/memories?limit=50&state=active';
    const oldData = envelope({
      data: [memory({ title: '旧状态记录', unitType: 'context' })],
      page: { total: 80, hasMore: true, nextCursor: 'old-cursor' },
    });
    mockUseFetchJson.mockImplementation((url: string) => ({
      data: oldData,
      dataUrl: oldUrl,
      loading: url !== oldUrl,
      error: null,
      refresh: vi.fn(),
    }));
    renderPage();
    fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'archived' } });
    fireEvent.click(screen.getByRole('button', { name: '背景事实' }));
    expect(screen.queryByRole('link', { name: '旧状态记录' })).toBeNull();
    expect(
      mockUseFetchJson.mock.calls.some(
        ([url]) => String(url).includes('state=archived') && String(url).includes('cursor='),
      ),
    ).toBe(false);
  });

  it('translates state options and preserves the raw title when the locale changes', async () => {
    mockData(envelope());
    renderPage();
    await act(() => webI18n.changeLanguage('en'));
    const status = screen.getByRole('combobox', { name: 'Status' });
    expect(within(status).getByRole('option', { name: 'Active' })).toBeInTheDocument();
    expect(within(status).getByRole('option', { name: 'Archived' })).toBeInTheDocument();
    expect(within(status).queryByRole('option', { name: '现行' })).toBeNull();
    expect(screen.getByRole('link', { name: '标题一' })).toBeInTheDocument();
  });
});

async function memoryEngine() {
  const engine = i18next.createInstance();
  await engine.init({ resources: memoryCopyResources, lng: 'zh-CN', fallbackLng: false });
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const)
    engine.addResourceBundle(locale, 'translation', productErrorResources[locale].translation, true, true);
  return engine;
}

it('keeps search input and selected state while an existing failure re-renders in four languages', async () => {
  const engine = await memoryEngine();
  const failure = productFailure('nmem_timeout', {});
  mockData(envelope({ ok: false, error: { code: 'nmem_timeout', message: 'raw timeout', retryable: true, failure } }));
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter>
        <MemoryLibraryPage />
      </MemoryRouter>
    </I18nextProvider>,
  );
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'raw query' } });
  fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'archived' } });
  const urls = mockUseFetchJson.mock.calls.map(([url]) => url);
  for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
    await act(() => engine.changeLanguage(locale));
    const copy = memoryCopyResources[locale].translation.memoryLibrary;
    expect(screen.getByRole('searchbox')).toHaveValue('raw query');
    expect(screen.getByRole('combobox', { name: copy.state })).toHaveValue('archived');
    expect(screen.getByText(productErrorResources[locale].translation.productError.nmemTimeout)).toBeInTheDocument();
    expect(screen.queryByText('raw timeout')).toBeNull();
    expect(mockUseFetchJson.mock.calls.every(([url]) => urls.includes(url))).toBe(true);
  }
});
