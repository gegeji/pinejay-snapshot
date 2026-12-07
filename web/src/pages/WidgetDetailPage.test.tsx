import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';

import { productFailure } from '../../../src/shared/i18n/product-errors';
import { resetNavigationHistory, useNavigationHistory } from '../lib/navigationHistory';
import WidgetDetailPage from './WidgetDetailPage';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetNavigationHistory();
  window.history.replaceState(null, '', '/');
});

interface StubWidget {
  id: string;
  title: string | null;
  description: string | null;
  createdAt: number;
  status: 'draft' | 'published';
  createdByAgentGroup: string;
  createdBySession: string | null;
  origin: string;
}

function widget(id: string, title: string, extra: Partial<StubWidget> = {}): StubWidget {
  return {
    id,
    title,
    description: null,
    createdAt: 1_780_000_000_000,
    status: 'published',
    createdByAgentGroup: 'g1',
    createdBySession: null,
    origin: 'agent',
    ...extra,
  };
}

function json(status: number, body: unknown) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

function stub(
  widgets: StubWidget[],
  options: { deleted?: string[]; onDelete?: (url: string, init?: RequestInit) => unknown } = {},
) {
  const mock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/delete')) return json(200, options.onDelete ? options.onDelete(url, init) : { ok: true });
    if (url.startsWith('/api/runtime-board/widgets?')) {
      return json(200, { widgets: widgets.filter((w) => w.origin === 'agent').slice(0, 1), nextCursor: null });
    }
    const detail = /^\/api\/runtime-board\/widgets\/([^/?]+)$/.exec(url);
    if (detail) {
      const id = decodeURIComponent(detail[1]);
      if (options.deleted?.includes(id)) return json(410, { error: 'widget_deleted' });
      const found = widgets.find((w) => w.id === id);
      if (found) return json(200, { widget: found });
      const failure = productFailure('tools_widget_not_found', {});
      return json(404, { error: 'widget_not_found', errorCode: failure.code, errorMessage: failure.message });
    }
    return json(404, {});
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

function WidgetRoutes({ widgetId }: { widgetId: string }) {
  useNavigationHistory();
  return (
    <Routes>
      <Route path="/widgets/:id" element={<WidgetDetailPage />} />
      <Route path="*" element={<Link to={`/widgets/${widgetId}`}>Open widget</Link>} />
    </Routes>
  );
}

function renderPage(widgetId: string, from?: string) {
  window.history.replaceState({ idx: 0 }, '', from ?? `/widgets/${widgetId}`);
  const page = render(
    <BrowserRouter>
      <WidgetRoutes widgetId={widgetId} />
    </BrowserRouter>,
  );
  if (from) fireEvent.click(screen.getByRole('link', { name: 'Open widget' }));
  return page;
}

const filteredGallery = '/widgets?channel=synthetic-channel&group=session';

describe('WidgetDetailPage', () => {
  it('renders widget title and iframe', async () => {
    const fetchMock = stub([widget('widget_test123', '测试图表', { description: '这是一个测试图表' })]);

    renderPage('widget_test123');

    await waitFor(() => expect(screen.getByText('测试图表')).toBeInTheDocument());
    const iframe = screen.getByTitle('测试图表');
    expect(iframe).toHaveAttribute('src', '/widget/widget_test123');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/runtime-board/widgets/widget_test123');
  });

  it('grows the frame to the viewer height and lets its links open new windows', async () => {
    stub([widget('widget_test123', '测试图表')]);
    let report = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          report = callback;
        }
        observe() {}
        disconnect() {}
      },
    );

    renderPage('widget_test123');

    const iframe = (await screen.findByTitle('测试图表')) as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')?.split(' ')).toContain('allow-popups');

    const body = { offsetHeight: 2400 };
    Object.defineProperty(iframe, 'contentDocument', { value: { body } });
    fireEvent.load(iframe);
    expect(iframe.style.minHeight).toBe('2400px');

    body.offsetHeight = 3100;
    act(() => report());
    expect(iframe.style.minHeight).toBe('3100px');
  });

  it('opens a widget that is not the newest in the gallery', async () => {
    stub([widget('widget_newest', '最新'), widget('widget_older', '较早的图'), widget('widget_oldest', '最早')]);

    renderPage('widget_older');

    await waitFor(() => expect(screen.getByText('较早的图')).toBeInTheDocument());
    expect(screen.getByTitle('较早的图')).toHaveAttribute('src', '/widget/widget_older');
    expect(screen.queryByText('Widget 不存在')).not.toBeInTheDocument();
  });

  it('opens Host-generated and draft widgets', async () => {
    stub([
      widget('widget_agent', 'Agent 图'),
      widget('widget_host', '系统生成', { origin: 'host:chronicle' }),
      widget('widget_draft', '草稿', { status: 'draft' }),
    ]);

    const host = renderPage('widget_host');
    await waitFor(() => expect(screen.getByText('系统生成')).toBeInTheDocument());
    host.unmount();

    renderPage('widget_draft');
    await waitFor(() => expect(screen.getByText('草稿')).toBeInTheDocument());
  });

  it('returns to the filtered gallery when the widget is gone', async () => {
    stub([widget('widget_newest', '最新')], { deleted: ['widget_gone'] });

    renderPage('widget_gone', filteredGallery);

    await screen.findByText('此 Widget 已被删除。');
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe(filteredGallery));
  });

  it('returns to the filtered gallery after confirming deletion', async () => {
    let deleteUrl = '';
    stub([widget('widget_newest', '最新'), widget('widget_del', '待删除')], {
      onDelete: (url, init) => {
        deleteUrl = url;
        const body = init?.body ? JSON.parse(init.body as string) : {};
        if (body.confirm) return { ok: true };
        return { requiresConfirm: true, summary: '确认删除此 Widget。' };
      },
    });

    renderPage('widget_del', filteredGallery);

    await waitFor(() => expect(screen.getByText('待删除')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => expect(screen.getByText('确认删除此 Widget。')).toBeInTheDocument());
    expect(deleteUrl).toBe('/api/runtime-board/widgets/widget_del/delete');

    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));

    await waitFor(() => expect(window.location.pathname + window.location.search).toBe(filteredGallery));
  });

  it.each([
    [filteredGallery, filteredGallery],
    ['/issues', '/widgets'],
    [undefined, '/widgets'],
  ])('returns from a failed load entered from %s to %s', async (from, destination) => {
    stub([widget('widget_newest', '最新')]);

    renderPage('widget_notfound', from);

    await waitFor(() => expect(screen.getByText('Widget 不存在')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe(destination));
  });

  it('provides back button to return to list', async () => {
    stub([widget('widget_newest', '最新'), widget('widget_back', '返回测试')]);

    renderPage('widget_back');

    await waitFor(() => expect(screen.getByText('返回测试')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('link', { name: '可视化' }));

    await waitFor(() => expect(window.location.pathname).toBe('/widgets'));
  });
});
