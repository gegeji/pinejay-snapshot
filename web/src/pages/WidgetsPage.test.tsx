import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import WidgetsPage from './WidgetsPage';

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const BASE = 'http://127.0.0.1:3200';

function withCounts(list: unknown): unknown {
  const body = list as { widgets?: { createdByAgentGroup: string }[]; counts?: unknown };
  if (!body.widgets || body.counts) return list;
  const byAgentGroup: Record<string, number> = {};
  for (const w of body.widgets) byAgentGroup[w.createdByAgentGroup] = (byAgentGroup[w.createdByAgentGroup] ?? 0) + 1;
  return { ...body, counts: { total: body.widgets.length, byAgentGroup, names: {} } };
}

function stub(
  list: unknown,
  widgetBaseUrl: string | null = BASE,
  onDelete?: (url: string, init?: RequestInit) => unknown,
): ReturnType<typeof vi.fn> {
  const mock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.startsWith('/api/chronicle/config')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, payload: { widgetBaseUrl } }) });
    }
    if (onDelete && url.includes('/delete')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => onDelete(url, init) });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => withCounts(list) });
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

function widget(over: Record<string, unknown>) {
  return {
    id: 'widget_00000000000000000000000000000000',
    title: 'Untitled',
    description: null,
    createdAt: 1_780_000_000_000,
    status: 'published',
    createdByAgentGroup: 'g1',
    createdBySession: null,
    origin: 'agent',
    ...over,
  };
}

function renderPage(entry = '/widgets') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <WidgetsPage />
    </MemoryRouter>,
  );
}

describe('WidgetsPage gallery', () => {
  it('renders a card with thumbnail, caption and viewer link pointing at widgetBaseUrl', async () => {
    stub({
      widgets: [
        widget({
          id: 'widget_abc',
          title: '收入构成',
          description: '2026 Q1 各业务线收入占比饼图',
          createdByAgentGroup: 'feed_intel',
        }),
      ],
      nextCursor: null,
    });

    renderPage();

    await waitFor(() => expect(screen.getByText('2026 Q1 各业务线收入占比饼图')).toBeInTheDocument());

    const link = screen.getByRole('link', { name: /收入构成/ });
    expect(link).toHaveAttribute('href', '/widgets/widget_abc');

    const img = screen.getByRole('img', { name: '收入构成' });
    expect(img).toHaveAttribute('src', '/api/widgets/widget_abc.png');
    expect(img).toHaveAttribute('loading', 'lazy');
  });

  it('heads today and yesterday by name with the date beside them, and writes only the clock time on cards', async () => {
    const now = Date.now();
    stub({
      widgets: [
        widget({ id: 'widget_today', title: '今日图', createdAt: now }),
        widget({ id: 'widget_yesterday', title: '昨日图', createdAt: now - 86_400_000 }),
      ],
      nextCursor: null,
    });
    renderPage();
    const today = await screen.findByRole('heading', { name: /^今天/ });
    expect(today.textContent).toMatch(/^今天.*月.*日.*1$/);
    expect(screen.getByRole('heading', { name: /^昨天/ })).toBeInTheDocument();
    const when = new Date(now);
    const clock = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
    expect(screen.getAllByText(clock).length).toBeGreaterThan(0);
    expect(screen.queryByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)).toBeNull();
  });

  it('shows 无说明 when a widget has no caption', async () => {
    stub({ widgets: [widget({ id: 'widget_x', title: 'T', description: null })], nextCursor: null });
    renderPage();
    await waitFor(() => expect(screen.getByText('无说明')).toBeInTheDocument());
  });

  it('keeps delete reachable without nesting it in a link when the renderer is offline', async () => {
    stub({ widgets: [widget({ id: 'widget_offline', title: 'Offline' })], nextCursor: null }, null, () => ({
      requiresConfirm: true,
      summary: '仍可删除。',
    }));
    renderPage();
    const button = await waitFor(() => screen.getByRole('button', { name: '删除 Offline' }));
    expect(button.closest('a')).toBeNull();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText('仍可删除。')).toBeInTheDocument());
  });

  it('renders an empty-state when there are no widgets', async () => {
    stub({ widgets: [], nextCursor: null });
    renderPage();
    await waitFor(() => expect(screen.getByText(/还没有可视化组件/)).toBeInTheDocument());
  });

  it('offers 下一页 when the list is paginated', async () => {
    stub({ widgets: [widget({ id: 'widget_p' })], nextCursor: 'opaque-cursor' });
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: '下一页' })).toBeInTheDocument());
  });
});

describe('WidgetsPage counts', () => {
  const counts = {
    total: 68,
    byAgentGroup: { alpha: 21, beta: 19, gamma: 28 },
    names: { alpha: '美妆课', beta: '资讯雷达' },
  };

  it('still lists the widgets when an older Host sends no counts', async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          url.startsWith('/api/chronicle/config')
            ? { ok: true, payload: { widgetBaseUrl: BASE } }
            : { widgets: [widget({ id: 'widget_a1', title: 'A1', createdByAgentGroup: 'alpha' })], nextCursor: null },
      }),
    ) as unknown as typeof fetch;
    renderPage();
    await waitFor(() => expect(screen.getByText('A1')).toBeInTheDocument());
  });

  it('shows the server total and per-channel counts, not the loaded page', async () => {
    stub({
      widgets: [
        widget({ id: 'widget_a1', title: 'A1', createdByAgentGroup: 'alpha' }),
        widget({ id: 'widget_b1', title: 'B1', createdByAgentGroup: 'beta' }),
      ],
      nextCursor: 'opaque-cursor',
      counts,
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('A1')).toBeInTheDocument());
    expect(screen.getByText(/共 68 个/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^全部\s*68$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^美妆课\s*21$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^gamma\s*28$/ })).toBeInTheDocument();
    expect(screen.getByText('已显示 2 / 68')).toBeInTheDocument();
  });

  it('titles topic groups with the server count and sends the cursor back untouched', async () => {
    const mock = stub({
      widgets: [widget({ id: 'widget_a1', title: 'A1', createdByAgentGroup: 'alpha' })],
      nextCursor: 'opaque-cursor',
      counts,
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('A1')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '按话题' }));
    const group = document.querySelector('[data-widget-group="alpha"]') as HTMLElement;
    expect(group.querySelector('h2')?.textContent).toContain('21');
    expect(group.querySelector('h2')?.textContent).toContain('美妆课');
    expect(screen.getAllByText('美妆课').length).toBeGreaterThan(1);

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => {
      expect(mock.mock.calls.some(([u]) => String(u).includes('cursor=opaque-cursor'))).toBe(true);
    });
  });

  it('keeps the other channel counts while one channel is filtered', async () => {
    stub({
      widgets: [widget({ id: 'widget_b1', title: 'B1', createdByAgentGroup: 'beta' })],
      nextCursor: null,
      counts,
    });
    renderPage();
    const chip = await waitFor(() => screen.getByRole('button', { name: /^资讯雷达\s*19$/ }));
    fireEvent.click(chip);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^资讯雷达\s*19$/, pressed: true })).toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: /^美妆课\s*21$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^全部\s*68$/ })).toBeInTheDocument();
  });
});

describe('WidgetsPage usability', () => {
  it('has a manual refresh button that re-reads the first page (INV-R1 fallback)', async () => {
    const mock = stub({ widgets: [widget({ id: 'widget_r', title: 'R' })], nextCursor: null });
    renderPage();
    await waitFor(() => expect(screen.getByText('R')).toBeInTheDocument());
    const before = mock.mock.calls.filter(([u]) => String(u).startsWith('/api/runtime-board/widgets')).length;
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }));
    await waitFor(() => {
      const after = mock.mock.calls.filter(([u]) => String(u).startsWith('/api/runtime-board/widgets')).length;
      expect(after).toBe(before + 1);
    });
  });

  it('switches to list view: rows carry no <img> and the choice persists to localStorage', async () => {
    stub({ widgets: [widget({ id: 'widget_l', title: 'ListMe', description: 'cap' })], nextCursor: null });
    renderPage();
    await waitFor(() => expect(screen.getByText('ListMe')).toBeInTheDocument());
    expect(document.querySelector('img')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /列表/ }));
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('[data-widget-row="widget_l"]')).not.toBeNull();
    expect(window.localStorage.getItem('nanoclaw.widgets.view')).toBe('list');
  });

  it('groups by channel when 按话题 is selected', async () => {
    stub({
      widgets: [
        widget({ id: 'widget_a1', title: 'A1', createdByAgentGroup: 'alpha' }),
        widget({ id: 'widget_b1', title: 'B1', createdByAgentGroup: 'beta' }),
      ],
      nextCursor: null,
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('A1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '按话题' }));
    expect(document.querySelector('[data-widget-group="alpha"]')).not.toBeNull();
    expect(document.querySelector('[data-widget-group="beta"]')).not.toBeNull();
  });

  it('groups by session with a readable label', async () => {
    stub({
      widgets: [
        widget({ id: 'widget_s1', title: 'S1', createdBySession: 'sess-12345678abcdefgh' }),
        widget({ id: 'widget_s2', title: 'S2', createdBySession: null }),
      ],
      nextCursor: null,
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('S1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '按会话' }));
    expect(document.querySelector('[data-widget-group="sess-12345678abcdefgh"]')).not.toBeNull();
    expect(screen.getByText(/会话 …abcdefgh/)).toBeInTheDocument();
    expect(screen.getByText(/无会话/)).toBeInTheDocument();
  });

  it('channel chips appear for >1 channel and filter server-side via agentGroupId', async () => {
    const mock = stub({
      widgets: [
        widget({ id: 'widget_a1', title: 'A1', createdByAgentGroup: 'alpha' }),
        widget({ id: 'widget_b1', title: 'B1', createdByAgentGroup: 'beta' }),
      ],
      nextCursor: null,
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('A1')).toBeInTheDocument());

    const chip = await waitFor(() => screen.getByRole('button', { name: /^beta\s*1$/ }));
    fireEvent.click(chip);
    await waitFor(() => {
      const filtered = mock.mock.calls.some(([u]) => String(u).includes('agentGroupId=beta'));
      expect(filtered).toBe(true);
    });
  });

  it('opens with the channel the address names selected, so a return from a widget keeps it', async () => {
    const mock = stub({
      widgets: [
        widget({ id: 'widget_a1', title: 'A1', createdByAgentGroup: 'alpha' }),
        widget({ id: 'widget_b1', title: 'B1', createdByAgentGroup: 'beta' }),
      ],
      nextCursor: null,
    });
    renderPage('/widgets?channel=beta&group=channel');
    const chip = await waitFor(() => screen.getByRole('button', { name: /^beta\s*1$/ }));
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(mock.mock.calls.some(([u]) => String(u).includes('agentGroupId=beta'))).toBe(true);
    expect(document.querySelector('[data-group-mode]')).toHaveAttribute('data-group-mode', 'channel');
  });

  it('has no source switch and never sends an origin filter', async () => {
    const mock = stub({ widgets: [widget({ id: 'widget_a', title: 'A' })], nextCursor: null });
    renderPage();
    await waitFor(() => expect(screen.getByText('A')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '系统生成' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Agent 生成' })).toBeNull();
    const listCalls = mock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/runtime-board/widgets'));
    expect(listCalls.length).toBeGreaterThan(0);
    expect(listCalls.every((u) => !u.includes('origin='))).toBe(true);
  });

  it('delete: probe → server-authored confirm → confirmed POST removes the widget', async () => {
    const deleteCalls: { body: Record<string, unknown> }[] = [];
    stub({ widgets: [widget({ id: 'widget_d', title: 'DelMe' })], nextCursor: null }, BASE, (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      deleteCalls.push({ body });
      if (body.confirm === true) return { ok: true, alreadyDeleted: false };
      return { requiresConfirm: true, summary: '服务端撰写的删除说明:不可恢复。', opId: body.opId };
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('DelMe')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /删除 DelMe/ }));
    await waitFor(() => expect(screen.getByText('服务端撰写的删除说明:不可恢复。')).toBeInTheDocument());

    fireEvent.click(screen.getByText('确认删除'));
    await waitFor(() => expect(screen.queryByText('DelMe')).not.toBeInTheDocument());

    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls[0].body.confirm).toBeUndefined();
    expect(deleteCalls[1].body.confirm).toBe(true);
    expect(deleteCalls[1].body.opId).toBe(deleteCalls[0].body.opId);
  });
});
