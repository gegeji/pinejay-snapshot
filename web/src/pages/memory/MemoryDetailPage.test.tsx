import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { memoryCopyResources } from '../../../../src/shared/i18n/memory-settings-copy';
import { productErrorResources } from '../../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';

import MemoryDetailPage from './MemoryDetailPage';
import MemoryLayout from './MemoryLayout';
import type { EvolvesView, MemoryView, ThreadView } from './types';
import { webI18n } from '../../i18n';

const MEMORY: MemoryView = {
  id: 'mem-1',
  title: 'nMem governance needs lifecycle signals',
  content: '日报失效的根因是生命周期信号缺失。',
  source: 'agent',
  state: 'active',
  importance: 0.9,
  confidence: 0.85,
  labels: [],
  unitType: 'fact',
  spaceId: 'default',
  sourceThread: { id: 'codex-1', title: '治理频道实现', source: 'codex', space_id: 'default' },
  createdAt: '2026-07-15T10:49:43Z',
  updatedAt: null,
  eventTime: null,
  metadata: {
    distillation_type: 'simple_llm',
    thread_source: 'codex',
    unit_type_source: 'default',
    unit_type_rationale: 'Distillation output omitted unit_type.',
    memory_index: 2,
    total_memories: 2,
    unit_type: 'fact',
    created_at: '2026-07-15T10:49:43Z',
    future_nmem_field: 'schema drift value',
  },
};

const EVOLVES: EvolvesView = {
  edges: [
    {
      direction: 'upstream',
      relation: 'enriches',
      counterpartId: 'mem-old',
      counterpartTitle: '旧 typed-K 候选',
      counterpartExcerpt: 'typed-K overlay',
      confidence: 0.8,
      detectedBy: 'memory_created_direct_review',
      reviewed: false,
      reason: 'Distilled memory supersedes an existing memory.',
      createdAt: '2026-07-15T10:49:43Z',
    },
    {
      direction: 'downstream',
      relation: 'invalidates',
      counterpartId: 'mem-new',
      counterpartTitle: '当前研究状态',
      counterpartExcerpt: 'shell-kNN',
      confidence: null,
      detectedBy: null,
      reviewed: true,
      reason: null,
      createdAt: null,
    },
  ],
  total: 2,
  truncated: false,
};

const THREAD: ThreadView = {
  id: 'codex-1',
  title: '治理频道实现',
  summary: '线程摘要。',
  source: 'codex',
  spaceId: 'default',
  project: 'NanoClaw',
  workspace: '/Users/example/Downloads/NanoClaw',
  createdAt: '2026-07-15T10:02:35Z',
  updatedAt: '2026-07-15T11:12:31Z',
  messages: [
    { id: 'msg-0', role: 'assistant', content: '第一条消息', excerpted: true, timestamp: null, orderIndex: 0 },
  ],
  totalMessages: 50,
  truncated: true,
};

function mockApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/evolves')
        ? { ok: true, data: EVOLVES, service: { online: true, degraded: false, checkedAt: '' } }
        : url.includes('/threads/')
          ? { ok: true, data: THREAD, service: { online: true, degraded: false, checkedAt: '' } }
          : { ok: true, data: MEMORY, service: { online: true, degraded: false, checkedAt: '' } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
}

function renderPage(useDefaultApi = true) {
  if (useDefaultApi) mockApi();
  return render(
    <MemoryRouter initialEntries={['/memory/memories/mem-1?state=active']}>
      <Routes>
        <Route path="/memory/memories/:id" element={<MemoryDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await webI18n.changeLanguage('zh-CN');
});

describe('MemoryDetailPage', () => {
  it.each(['/memory', '/memory/settings', '/memory/memories/mem-1/extra'])(
    'draws no separate Memory navigation strip on %s',
    (path) => {
      render(
        <MemoryRouter initialEntries={[path]}>
          <MemoryLayout />
        </MemoryRouter>,
      );
      expect(screen.queryByRole('navigation', { name: 'nMem 视图' })).not.toBeInTheDocument();
    },
  );
  it('shows lifecycle and type labels and copies the complete identifier', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    renderPage();
    await user.click(await screen.findByRole('button', { name: '复制完整编号' }));
    expect(write).toHaveBeenCalledWith(MEMORY.id);
    expect(await screen.findByRole('status')).toHaveTextContent('已复制完整编号');
    expect(screen.getByText('现行')).toBeVisible();
    expect(screen.getByText('背景事实')).toBeVisible();
    const requestsBeforeLocale = vi.mocked(fetch).mock.calls.length;
    await act(async () => {
      await webI18n.changeLanguage('en');
    });
    expect(screen.getByRole('status')).toHaveTextContent('Full identifier copied');
    expect(screen.getByText(MEMORY.content)).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(requestsBeforeLocale);

    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/mem-old?')
          ? Promise.resolve(
              new Response(JSON.stringify({ ok: true, data: { ...MEMORY, id: 'mem-old', title: '另一条记忆' } })),
            )
          : originalFetch(input, init),
      ),
    );
    await user.click(screen.getByRole('link', { name: '旧 typed-K 候选' }));
    await screen.findByRole('heading', { name: '另一条记忆' });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('does not retain the previous body after a linked memory fails to load', async () => {
    const user = userEvent.setup();
    renderPage();
    const link = await screen.findByRole('link', { name: '旧 typed-K 候选' });
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/mem-old')
          ? Promise.resolve(new Response('{}', { status: 503 }))
          : original(input, init),
      ),
    );
    await user.click(link);
    expect(await screen.findByText('当前记忆无法读取。')).toBeVisible();
    expect(screen.queryByText(MEMORY.content)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '治理频道实现' })).not.toBeInTheDocument();
  });

  it('renders the relation table with a linked counterpart', async () => {
    renderPage();
    await screen.findByText('取代关系');

    expect(screen.getByRole('link', { name: '旧 typed-K 候选' })).toHaveAttribute(
      'href',
      '/memory/memories/mem-old?state=active',
    );
  });

  it('renders the fact strip and original content without provenance metrics', async () => {
    const { container } = renderPage();
    await screen.findByText('正文');

    expect(screen.getByText('编号（nmem 命令行用）')).toBeInTheDocument();
    expect(screen.getByText('日报失效的根因是生命周期信号缺失。')).toBeInTheDocument();

    expect(container.querySelectorAll('pre')).toHaveLength(0);
  });

  it('keeps the source section readable', async () => {
    renderPage();
    await screen.findByText('来源');

    expect(screen.getAllByText('治理频道实现')).toHaveLength(1);
    const sourceLink = screen.getByRole('link', { name: '治理频道实现' });
    expect(sourceLink).toHaveAttribute('href', 'nowledgemem://thread/codex-1');
    expect(sourceLink.querySelector('svg.lucide-external-link')).not.toBeNull();
    expect(sourceLink.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(sourceLink).not.toHaveAttribute('target');
  });

  it('stays read-only and renders no raw JSON block for evolves, metadata, or the thread', async () => {
    const { container } = renderPage();
    await screen.findByText('取代关系');

    expect(container.querySelectorAll('pre')).toHaveLength(0);
    expect(screen.queryByText(/older_id|newer_id|content_relation/)).not.toBeInTheDocument();
    expect(screen.queryByText(/node_type|related_memories|semantic_field/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '去 nMem App 编辑' })).toBeInTheDocument();
  });

  it('degrades to a notice when nMem cannot serve the relations', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const body = url.includes('/evolves')
          ? {
              ok: false,
              service: { online: false, degraded: true, checkedAt: '' },
              error: { code: 'nmem_unavailable', message: 'nMem is unavailable', retryable: true },
            }
          : { ok: true, data: MEMORY, service: { online: true, degraded: false, checkedAt: '' } };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    render(
      <MemoryRouter initialEntries={['/memory/memories/mem-1']}>
        <Routes>
          <Route path="/memory/memories/:id" element={<MemoryDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('无法连接记忆服务，请检查服务状态。')).toBeInTheDocument());
    expect(screen.getByText('日报失效的根因是生命周期信号缺失。')).toBeInTheDocument();
  });

  it.each([
    ['future_state', 'future_type'],
    ['toString', 'constructor'],
  ])('keeps unknown server values %s/%s literal in English', async (state, unitType) => {
    const unknown: MemoryView = { ...MEMORY, state, unitType };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const data = url.includes('/evolves') ? EVOLVES : url.includes('/threads/') ? THREAD : unknown;
        return new Response(
          JSON.stringify({ ok: true, data, service: { online: true, degraded: false, checkedAt: '' } }),
        );
      }),
    );
    await webI18n.changeLanguage('en');
    renderPage(false);
    expect(await screen.findByText(state)).toBeVisible();
    expect(screen.getByText(unitType)).toBeVisible();
    expect(screen.getByText('enriches')).toBeVisible();
    expect(screen.getByText('Body')).toBeVisible();
  });

  it('reports clipboard rejection for the displayed identifier only', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    renderPage();
    await user.click(await screen.findByRole('button', { name: '复制完整编号' }));
    expect(await screen.findByRole('status')).toHaveTextContent(`复制失败，请手动复制：${MEMORY.id}`);
  });

  it('keeps the latest-conclusion row only after a complete active read without downstream edges', async () => {
    const upstreamOnly: EvolvesView = { ...EVOLVES, edges: [EVOLVES.edges[0]], total: 1, truncated: false };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const data = url.includes('/evolves') ? upstreamOnly : url.includes('/threads/') ? THREAD : MEMORY;
        return new Response(
          JSON.stringify({ ok: true, data, service: { online: true, degraded: false, checkedAt: '' } }),
        );
      }),
    );
    renderPage(false);
    expect(await screen.findByText('无，本条仍是最新结论。')).toBeVisible();
    expect(screen.getByText('被取代')).toBeVisible();
    expect(screen.getByText('现行，没有被后来的记忆取代')).toBeVisible();
  });

  it('does not claim a latest conclusion for truncated or failed relation reads', async () => {
    const truncated: EvolvesView = { ...EVOLVES, edges: [], total: 2, truncated: true };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const body = url.includes('/evolves')
          ? { ok: true, data: truncated, service: { online: true, degraded: false, checkedAt: '' } }
          : { ok: true, data: MEMORY, service: { online: true, degraded: false, checkedAt: '' } };
        return new Response(JSON.stringify(body));
      }),
    );
    renderPage(false);
    expect(await screen.findByText('关系结果不完整，无法判断当前结论。')).toBeVisible();
    expect(screen.queryByText('无，本条仍是最新结论。')).not.toBeInTheDocument();
  });
});

async function memoryEngine() {
  const engine = i18next.createInstance();
  await engine.init({ resources: memoryCopyResources, lng: 'zh-CN', fallbackLng: false });
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const)
    engine.addResourceBundle(locale, 'translation', productErrorResources[locale].translation, true, true);
  return engine;
}

it('keeps detail content and copied state while four languages update with no requests', async () => {
  const engine = await memoryEngine();
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  mockApi();
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/memory/memories/mem-1']}>
        <Routes>
          <Route path="/memory/memories/:id" element={<MemoryDetailPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await user.click(await screen.findByRole('button', { name: '复制完整编号' }));
  const requests = vi.mocked(fetch).mock.calls.length;
  for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
    await act(() => engine.changeLanguage(locale));
    const copy = memoryCopyResources[locale].translation.memoryDetail;
    expect(screen.getByRole('status')).toHaveTextContent(copy.copySuccess);
    expect(screen.getByText(copy.body)).toBeInTheDocument();
    expect(screen.getByText(MEMORY.content)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(requests);
  }
});
