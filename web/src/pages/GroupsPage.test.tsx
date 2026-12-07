import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act } from '@testing-library/react';
import { groupCopyResources } from '../../../src/shared/i18n/group-copy';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import GroupsPage from './GroupsPage';
import type { GroupListItem } from '../hooks/useGroupsList';
import { webI18n } from '../i18n';

afterEach(async () => {
  vi.restoreAllMocks();
  await webI18n.changeLanguage('zh-CN');
});

function item(over: Partial<GroupListItem> = {}): GroupListItem {
  return {
    agentGroupId: 'g1',
    name: 'Research Bot',
    folder: 'research_bot',
    createdAt: '2026-07-01T00:00:00.000Z',
    provider: 'codex',
    modelRoutes: [{ provider: 'codex', model: 'gpt-5.6-sol' }],
    effort: 'high',
    hasConfigRow: true,
    boundChannels: 2,
    sessions: 5,
    activeSessions: 1,
    lastActive: '2026-07-02T10:00:00.000Z',
    archivedAt: null,
    category: 'admin',
    ...over,
  };
}

function stub(groups: GroupListItem[]): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/runtime-board/groups') {
      return { ok: true, status: 200, json: async () => ({ groups }) } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }) as unknown as typeof fetch;
}

function renderPage(groups: GroupListItem[]) {
  stub(groups);
  render(
    <MemoryRouter initialEntries={['/groups']}>
      <GroupsPage />
    </MemoryRouter>,
  );
}

async function card(id: string): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector(`[data-group-row="${id}"]`)).not.toBeNull());
  return document.querySelector(`[data-group-row="${id}"]`) as HTMLElement;
}

describe('GroupsPage read-only list', () => {
  it('renders a row per agent with type, exact model, effort, bound topics and sessions', async () => {
    renderPage([item()]);
    const el = await card('g1');
    expect(within(el).getByText('Research Bot')).toBeTruthy();
    expect(el.querySelector('[data-model-route="codex"]')!.textContent).toBe('gpt-5.6-sol');
    const cells = within(el)
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
    expect(cells).toContain('admin');
    expect(cells).toContain('high');
    expect(cells).toContain('2');
    expect(cells).toContain('5');
  });

  it('keeps every column in a fixed-width slot so the rows line up with the head', async () => {
    renderPage([item(), item({ agentGroupId: 'g2', name: 'Second' })]);
    await card('g2');
    const widths = (id: string) =>
      Array.from(document.querySelectorAll(`[data-group-row="${id}"] [role="cell"]`)).map(
        (cell) => (cell as HTMLElement).style.width,
      );
    expect(widths('g1')).toEqual(widths('g2'));
    const head = Array.from(document.querySelectorAll('[role="columnheader"]')).map(
      (cell) => (cell as HTMLElement).style.width,
    );
    expect(head.filter(Boolean).length).toBeGreaterThanOrEqual(7);
  });

  it('marks the agent being deleted with the weak theme ground, not a gray one', async () => {
    stubWithDelete(
      [item()],
      [{ ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary: 'scope' }) }],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    expect(el.getAttribute('data-selected')).toBeNull();
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(el.getAttribute('data-selected')).toBe('true'));
    expect((el.querySelector('[role="row"]') as HTMLElement).className).toContain('bg-accent-soft');
    expect((el.querySelector('[role="row"]') as HTMLElement).className).not.toContain('bg-sidebar');
  });

  it('does not colour the row actions red: delete is a quiet text action until its confirm dialog', async () => {
    renderPage([item()]);
    const el = await card('g1');
    const del = within(el).getByRole('button', { name: '删除' });
    expect(del.className).not.toMatch(/danger|red/);
  });

  it('collapses a long list behind 显示其余 N 个智能体 and expands it in place', async () => {
    const many = Array.from({ length: 15 }, (_, index) => item({ agentGroupId: `g${index}`, name: `Agent ${index}` }));
    renderPage(many);
    await card('g0');
    expect(document.querySelectorAll('[data-group-row]')).toHaveLength(12);
    fireEvent.click(screen.getByRole('button', { name: '显示其余 3 个智能体' }));
    expect(document.querySelectorAll('[data-group-row]')).toHaveLength(15);
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(document.querySelectorAll('[data-group-row]')).toHaveLength(12);
  });

  it('says 空闲, 未启动 and N 个运行中 from the sessions the snapshot reports', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/runtime-board/groups') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [
              item({ agentGroupId: 'busy', name: 'Busy', sessions: 3 }),
              item({ agentGroupId: 'quiet', name: 'Quiet', sessions: 2 }),
              item({ agentGroupId: 'fresh', name: 'Fresh', sessions: 0, lastActive: null }),
            ],
          }),
        } as Response;
      }
      if (url.startsWith('/api/runtime-board/snapshot')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schemaVersion: 2,
            entities: {
              agentGroups: [],
              sessions: [
                { id: 's1', agentGroupId: 'busy', healthStatus: 'running', heartbeat: {} },
                { id: 's2', agentGroupId: 'busy', healthStatus: 'idle', heartbeat: {} },
              ],
            },
            taskLabels: {},
            summary: {},
            usage: {},
            readErrors: [],
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(within(document.querySelector('[data-group-row="busy"]')!).getByText('1 个运行中')).toBeTruthy(),
    );
    expect(within(document.querySelector('[data-group-row="quiet"]')!).getByText('空闲')).toBeTruthy();
    expect(within(document.querySelector('[data-group-row="fresh"]')!).getByText('未启动')).toBeTruthy();
  });

  it('deep-links each agent to its config lens', async () => {
    renderPage([item()]);
    const el = await card('g1');
    const cfg = within(el).getByRole('link', { name: '配置' });
    expect(cfg.getAttribute('href')).toBe('/groups/g1/config');
  });

  it('shows the resolved installation model instead of an ambiguous default label', async () => {
    renderPage([
      item({
        agentGroupId: 'g2',
        provider: 'codex',
        modelRoutes: [{ provider: 'codex', model: 'gpt-5.6-sol' }],
        effort: null,
      }),
    ]);
    const el = await card('g2');
    expect(el.querySelector('[data-provider]')!.textContent).toContain('gpt-5.6-sol');
    expect(el.querySelector('[data-provider]')!.textContent).not.toContain('默认');
  });

  it('lists an agent whose routes no longer parse with the error and reason, beside the healthy ones', async () => {
    renderPage([
      item({ agentGroupId: 'ok', name: 'Alpha' }),
      item({
        agentGroupId: 'bad',
        name: 'Beta',
        provider: 'unconfigured',
        modelRoutes: [],
        routeError: { reason: 'missing-api-outlet', routeId: 'zenmux' },
      }),
    ]);
    const bad = await card('bad');
    const cell = bad.querySelector('[data-route-error="missing-api-outlet"]')!;
    expect(cell.querySelector('[data-glyph="error"]')).not.toBeNull();
    expect(cell).toHaveTextContent('路由配置无效');
    expect(cell).toHaveTextContent('api-key 路由 zenmux 没有出口');
    expect(bad.textContent).toContain('high');
    const ok = await card('ok');
    expect(ok.querySelector('[data-route-error]')).toBeNull();
    expect(ok.querySelector('[data-model-route="codex"]')!.textContent).toContain('gpt-5.6-sol');
  });

  it('shows both model routes for the Chronicle adjudicator', async () => {
    renderPage([
      item({
        agentGroupId: 'chronicle_adjudicator',
        name: '核查官',
        modelRoutes: [
          { provider: 'codex', model: 'gpt-5.6-terra' },
          { provider: 'claude', model: 'claude-sonnet-4-6' },
        ],
        effort: 'xhigh',
      }),
    ]);
    const el = await card('chronicle_adjudicator');
    expect(el.querySelector('[data-model-route="codex"]')!.textContent).toContain('gpt-5.6-terra');
    expect(el.textContent).toContain('等 2 条');
    expect(el.querySelector('[data-model-routes]')!.getAttribute('title')).toContain('claude claude-sonnet-4-6');
  });

  it('renders 最近活跃 as the viewer local day and time: today, or the local date when older', async () => {
    const old = '2020-01-02T20:00:00.000Z';
    const local = new Date(old);
    const part = (n: number) => String(n).padStart(2, '0');
    const expected = `${local.getFullYear()}-${part(local.getMonth() + 1)}-${part(local.getDate())}`;
    renderPage([
      item({ agentGroupId: 'g3', lastActive: old }),
      item({ agentGroupId: 'g4', lastActive: new Date().toISOString() }),
    ]);
    const el = await card('g3');
    expect(el.textContent).toContain(expected);
    expect((await card('g4')).textContent).toMatch(/今天 \d{2}:\d{2}/);
  });

  it('has no CREATE control this slice (wizard UI deferred), but does have a delete button', async () => {
    renderPage([item()]);
    await card('g1');
    expect(screen.queryByRole('button', { name: /新建|创建|create/i })).toBeNull();
    expect(screen.getByRole('button', { name: /删除/ })).toBeTruthy();
  });

  it('shows an empty state when there are no agents', async () => {
    renderPage([]);
    await waitFor(() => expect(screen.getByText(/没有可显示的智能体/)).toBeTruthy());
  });

  it('re-renders loaded product copy on locale change without fetching the list again', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/runtime-board/groups') {
        return { ok: true, status: 200, json: async () => ({ groups: [item()] }) } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    await card('g1');
    expect(screen.getByRole('heading', { name: '智能体' })).toBeTruthy();

    await webI18n.changeLanguage('en');

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Agents' })).toBeTruthy());
    expect(screen.getByText('Research Bot')).toBeTruthy();
    expect(screen.getByText('gpt-5.6-sol')).toBeTruthy();
    expect(fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/runtime-board/groups')).toHaveLength(1);
  });
});

type DeleteResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

function stubWithDelete(groups: GroupListItem[], deleteResponses: DeleteResponse[]): ReturnType<typeof vi.fn> {
  let deleteCall = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/runtime-board/groups' && (!init || init.method === undefined)) {
      return { ok: true, status: 200, json: async () => ({ groups }) } as Response;
    }
    if (url.includes('/delete') && init?.method === 'POST') {
      const res = deleteResponses[Math.min(deleteCall, deleteResponses.length - 1)];
      deleteCall += 1;
      return res as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('GroupsPage — guarded delete', () => {
  it('probe → server-authored confirm summary → confirmed delete resends confirm:true and refreshes', async () => {
    const fetchMock = stubWithDelete(
      [item()],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({ requiresConfirm: true, summary: '将永久删除智能体「Research Bot」及其 5 条会话记录。' }),
        },
        { ok: true, status: 200, json: async () => ({ ok: true, deleted: true }) },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: /删除/ }));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByText('将永久删除智能体「Research Bot」及其 5 条会话记录。')).toBeTruthy();

    fireEvent.click(screen.getByText('确认删除'));

    await waitFor(() => {
      const deleteCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/delete'));
      expect(deleteCalls).toHaveLength(2);
    });
    const probeBody = JSON.parse(
      (fetchMock.mock.calls.find((c) => String(c[0]).includes('/delete'))![1] as RequestInit).body as string,
    );
    const confirmBody = JSON.parse(
      (fetchMock.mock.calls.filter((c) => String(c[0]).includes('/delete'))[1][1] as RequestInit).body as string,
    );
    expect(probeBody.confirm).toBeUndefined();
    expect(confirmBody.confirm).toBe(true);
    expect(confirmBody.opId).toBe(probeBody.opId);
  });

  it('guardrail #1: a 409 (live container) surfaces the stop-container hint and does NOT open a confirm dialog', async () => {
    stubWithDelete(
      [item()],
      [
        {
          ok: false,
          status: 409,
          json: async () => ({
            error: 'group_has_live_container',
            detail: '该智能体有运行中的容器,请先停止容器再删除。',
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: /删除/ }));

    await waitFor(() => expect(el.querySelector('[data-delete-error]')).not.toBeNull());
    expect(el.querySelector('[data-delete-error]')!.textContent).toContain('先停止容器');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the server-authored confirmation summary raw while its controls update language without another POST', async () => {
    const summary = '将永久删除智能体「Research Bot」及其 5 条会话记录。';
    const fetchMock = stubWithDelete(
      [item()],
      [{ ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary }) }],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

    await webI18n.changeLanguage('en');

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Delete agent “Research Bot”?' })).toBeTruthy());
    expect(screen.getByText(summary)).toBeTruthy();
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/delete'))).toHaveLength(1);
  });

  it('re-renders typed delete scope metadata across locales without another delete request', async () => {
    const fetchMock = stubWithDelete(
      [item()],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({
            requiresConfirm: true,
            summary: 'legacy scope retained exactly',
            summaryMessage: {
              key: 'groups.deleteConfirmSummary',
              params: {
                name: 'Research Bot',
                folder: 'research_bot',
                sessionFolder: 'research_bot',
                promptFolder: 'research_bot',
                sessions: 5,
                boundChannels: 2,
                logicalChannels: 2,
                members: 3,
                scopedRoles: 1,
                destinations: 1,
              },
            },
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(document.querySelector('[data-confirm-summary]')?.textContent).toContain('会话记录：5'));
    expect(screen.queryByText('legacy scope retained exactly')).toBeNull();

    await webI18n.changeLanguage('en');

    await waitFor(() =>
      expect(document.querySelector('[data-confirm-summary]')?.textContent).toContain('Session records: 5'),
    );
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/delete'))).toHaveLength(1);
  });

  it('falls back to raw confirmation text for an unknown future Host message key', async () => {
    const summary = 'future host scope remains raw';
    stubWithDelete(
      [item()],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({
            requiresConfirm: true,
            summary,
            summaryMessage: { key: 'groups.futureDeleteScope', params: {} },
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.getByText(summary)).toBeTruthy());

    await webI18n.changeLanguage('en');

    await waitFor(() => expect(screen.getByText(summary)).toBeTruthy());
  });

  it('gives an operation-specific check failure for unknown legacy errors without exposing diagnostics', async () => {
    const rawError = 'host_error: retained exactly';
    stubWithDelete([item()], [{ ok: false, status: 500, json: async () => ({ error: rawError }) }]);
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(el.querySelector('[data-delete-error]')?.textContent).toContain('尚未尝试删除'));

    await webI18n.changeLanguage('en');

    await waitFor(() =>
      expect(el.querySelector('[data-delete-error]')?.textContent).toContain('Deletion was not attempted'),
    );
  });

  it('re-renders the typed live-container fallback when its server detail is absent', async () => {
    stubWithDelete([item()], [{ ok: false, status: 409, json: async () => ({ error: 'group_has_live_container' }) }]);
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(el.querySelector('[data-delete-error]')?.textContent).toContain('先停止容器'));

    await webI18n.changeLanguage('en');

    await waitFor(() =>
      expect(el.querySelector('[data-delete-error]')?.textContent).toBe(
        'Agent g1 still has a running container. Stop it before deleting the agent.',
      ),
    );
  });

  it('uses known Host 409 detail metadata while retaining its raw fallback', async () => {
    const rawDetail = 'host detail remains available for older clients';
    stubWithDelete(
      [item()],
      [
        {
          ok: false,
          status: 409,
          json: async () => ({
            error: 'group_has_live_container',
            detail: rawDetail,
            detailMessage: { key: 'groups.deleteLiveContainer', params: {} },
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups']}>
        <GroupsPage />
      </MemoryRouter>,
    );
    const el = await card('g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(el.querySelector('[data-delete-error]')?.textContent).toContain('先停止容器'));
    expect(el.querySelector('[data-delete-error]')?.textContent).not.toContain(rawDetail);

    await webI18n.changeLanguage('en');

    await waitFor(() =>
      expect(el.querySelector('[data-delete-error]')?.textContent).toBe(
        'Agent g1 still has a running container. Stop it before deleting the agent.',
      ),
    );
  });
});

async function fourLanguageEngine() {
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(groupCopyResources).map(([locale, value]) => [
        locale,
        {
          translation: {
            ...value.translation,
            ...productErrorResources[locale as keyof typeof productErrorResources].translation,
          },
        },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    supportedLngs: ['zh-CN', 'en', 'zh-HK', 'ja'],
    interpolation: { escapeValue: false },
  });
  return engine;
}

describe('GroupsPage four-language resource slice', () => {
  it('keeps typed confirmation, facts and opId while changing all four languages in one mount', async () => {
    const engine = await fourLanguageEngine();
    const name = 'Demo 智能體 <alpha>';
    const fetchMock = stubWithDelete(
      [item({ name })],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({
            requiresConfirm: true,
            summary: 'legacy summary',
            summaryMessage: {
              key: 'groups.deleteConfirmSummary',
              params: {
                name,
                folder: 'research_bot',
                sessionFolder: 'research_bot',
                promptFolder: 'research_bot',
                sessions: 12003,
                boundChannels: 2,
                logicalChannels: 1,
                members: 3,
                scopedRoles: 0,
                destinations: 1,
              },
            },
          }),
        },
        { ok: true, status: 200, json: async () => ({ ok: true, deleted: true }) },
      ],
    );
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <GroupsPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    const el = await card('g1');
    expect(within(el).getByRole('link', { name: '智能体主页' })).toHaveAttribute('href', '/groups/g1');
    fireEvent.click(within(el).getByRole('button', { name: '删除' }));
    await screen.findByRole('dialog');
    const requests = fetchMock.mock.calls.length;
    for (const [locale, heading, memberLabel] of [
      ['zh-CN', '智能体', '成员：3'],
      ['en', 'Agents', 'members: 3'],
      ['zh-HK', '智能體', '成員：3'],
      ['ja', 'エージェント', 'メンバー登録：3件'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(document.querySelector('h1')).toHaveTextContent(heading);
      const dialog = screen.getByRole('dialog');
      expect(dialog.textContent).toContain(memberLabel);
      expect(dialog.textContent).toContain(name);
      expect(dialog.textContent).toContain('12,003');
      expect(dialog.textContent).toContain('data/v2-sessions/research_bot/');
      expect(dialog.textContent).toContain('agents/research_bot/');
      expect(fetchMock.mock.calls).toHaveLength(requests);
      expect(screen.queryByRole('textbox')).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/delete'))).toHaveLength(2));
    const writes = fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/delete'))
      .map((c) => JSON.parse(String(c[1]?.body)));
    expect(writes[1]).toEqual({ opId: writes[0].opId, confirm: true });
  });

  it('updates an already visible deletion check failure without retrying the write', async () => {
    const engine = await fourLanguageEngine();
    const fetchMock = stubWithDelete([item()], [{ ok: false, status: 503, json: async () => ({}) }]);
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <GroupsPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    fireEvent.click(within(await card('g1')).getByRole('button', { name: '删除' }));
    await screen.findByRole('alert');
    const requests = fetchMock.mock.calls.length;
    for (const [locale, text] of [
      ['zh-CN', '尚未尝试删除'],
      ['en', 'Deletion was not attempted'],
      ['zh-HK', '尚未嘗試刪除'],
      ['ja', '削除は実行していません'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('alert')).toHaveTextContent(text);
      expect(fetchMock.mock.calls).toHaveLength(requests);
    }
  });

  it('describes the filtered empty set without implying agents never existed', async () => {
    const engine = await fourLanguageEngine();
    stub([]);
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <GroupsPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('没有可显示的智能体。');
    for (const [locale, text] of [
      ['en', 'No agents to display.'],
      ['zh-HK', '沒有可顯示的智能體。'],
      ['ja', '表示できるエージェントはありません。'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    const groupReads = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => String(call[0]) === '/api/runtime-board/groups',
    );
    expect(groupReads).toHaveLength(1);
  });
});

describe('GroupsPage semantic failures in the mounted four-language page', () => {
  it.each([
    ['group_not_found', 404, false, ['不存在', 'does not exist', '找不到智能體', '見つかりません']],
    ['group_has_live_container', 409, false, ['运行中的容器', 'running container', '容器運行中', 'コンテナが稼働中']],
    [
      'group_delete_check_failed',
      500,
      false,
      ['尚未尝试删除', 'Deletion was not attempted', '尚未嘗試刪除', '削除は実行していません'],
    ],
    [
      'group_delete_failed',
      500,
      true,
      ['登记数据已回滚', 'Registration changes were rolled back', '登記資料已還原', '登録データの変更はロールバック'],
    ],
  ] as const)(
    'renders %s from the HTTP reference without freezing its reason or sending again',
    async (code, status, confirmed, texts) => {
      const engine = await fourLanguageEngine();
      const failure = productFailure(code, { group: 'g1' });
      const responses: DeleteResponse[] = [];
      if (confirmed)
        responses.push({
          ok: true,
          status: 200,
          json: async () => ({ requiresConfirm: true, summary: 'Server scope: Demo 智能體 <alpha>' }),
        });
      responses.push({
        ok: false,
        status,
        json: async () => ({
          ok: false,
          error: 'private unlocalized database sentence',
          errorCode: failure.code,
          errorMessage: failure.message,
        }),
      });
      const fetchMock = stubWithDelete([item({ name: 'Demo 智能體 <alpha>' })], responses);
      render(
        <I18nextProvider i18n={engine}>
          <MemoryRouter>
            <GroupsPage />
          </MemoryRouter>
        </I18nextProvider>,
      );
      fireEvent.click(within(await card('g1')).getByRole('button', { name: '删除' }));
      if (confirmed) fireEvent.click(await screen.findByRole('button', { name: '确认删除' }));
      await screen.findByRole('alert');
      const calls = fetchMock.mock.calls.length;
      for (const [i, locale] of ['zh-CN', 'en', 'zh-HK', 'ja'].entries()) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByRole('alert')).toHaveTextContent(texts[i]);
        expect(screen.getByRole('alert')).toHaveTextContent('g1');
        expect(screen.getByRole('alert')).not.toHaveTextContent('private unlocalized');
        expect(screen.getByText('Demo 智能體 <alpha>')).toBeInTheDocument();
        expect(fetchMock.mock.calls).toHaveLength(calls);
      }
      const writes = fetchMock.mock.calls
        .filter((call) => String(call[0]).includes('/delete'))
        .map((call) => JSON.parse(String(call[1]?.body)));
      expect(writes).toHaveLength(confirmed ? 2 : 1);
      if (confirmed) expect(writes[1]).toEqual({ opId: writes[0].opId, confirm: true });
    },
  );

  it('keeps an in-flight confirmation, opId and agent while changing language; network loss is an unknown result', async () => {
    const engine = await fourLanguageEngine();
    let rejectWrite!: (error: Error) => void;
    const pendingWrite = new Promise<Response>((_resolve, reject) => {
      rejectWrite = reject;
    });
    const fetchMock = stubWithDelete(
      [item()],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({ requiresConfirm: true, summary: 'Server scope Research Bot / research_bot' }),
        },
      ],
    );
    const baseFetch = globalThis.fetch;
    let writes = 0;
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/delete') && ++writes === 2) return pendingWrite;
      return baseFetch(input, init);
    });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <GroupsPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    fireEvent.click(within(await card('g1')).getByRole('button', { name: '删除' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认删除' }));
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN']) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('dialog')).toHaveTextContent('Server scope Research Bot / research_bot');
      expect(
        screen.getByRole('dialog').querySelector('button[data-confirm-primary]') ??
          screen.getByRole('dialog').querySelector('button:disabled'),
      ).not.toBeNull();
      expect(writes).toBe(2);
    }
    await act(async () => rejectWrite(new Error('internal-looking network diagnostic')));
    expect(await screen.findByRole('alert')).toHaveTextContent('尚无法确认智能体 g1 是否已删除');
    for (const [locale, text] of [
      ['en', 'Deletion of agent g1 could not be confirmed'],
      ['zh-HK', '尚未能確認智能體 g1 是否已刪除'],
      ['ja', '削除結果を確認できませんでした'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('alert')).toHaveTextContent(text);
      expect(writes).toBe(2);
    }
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/delete'))).toHaveLength(1);
  });
});
