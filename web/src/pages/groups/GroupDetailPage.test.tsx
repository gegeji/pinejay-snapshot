import { productErrorResources } from '../../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act } from '@testing-library/react';
import { groupCopyResources } from '../../../../src/shared/i18n/group-copy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import GroupDetailPage from './GroupDetailPage';
import { enumerateBuckets, usageWindow } from '../../hooks/useUsageLens';
import { webI18n } from '../../i18n';

afterEach(async () => {
  vi.restoreAllMocks();
  await webI18n.changeLanguage('zh-CN');
});

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function groupItem(over: Record<string, unknown> = {}) {
  return {
    agentGroupId: 'feed_intel',
    name: 'Feed Intel',
    folder: 'qa_generic_feed_intel',
    createdAt: '2026-06-01T00:00:00.000Z',
    provider: 'claude',
    modelRoutes: [{ provider: 'claude', model: 'claude-opus-5' }],
    effort: null,
    hasConfigRow: true,
    boundChannels: 1,
    sessions: 12,
    activeSessions: 2,
    lastActive: '2026-08-01T00:00:00.000Z',
    archivedAt: null,
    category: 'general-qa',
    ...over,
  };
}

const EMPTY_ISSUES = { issues: [], routineEventCount: 0, complete: true, scannedEventCount: 0, resolvedIssueKey: null };
const EMPTY_EVENTS = { events: [], hasMore: false, nextSince: null };

function emptySnapshot(sessions: unknown[] = []) {
  return {
    generatedAt: '2026-08-01T00:00:00.000Z',
    schemaVersion: 2,
    entities: { agentGroups: [], sessions, tasks: [] },
    events: [],
    edges: [],
    summary: {
      incidents: { info: 0, warn: 0, error: 0, critical: 0 },
      sessions: {},
      tasks: { running: 0, due: 0, upcoming: 0, failed: 0, paused: 0, completed: 0 },
      readErrors: 0,
    },
    usage: {
      windowHours: 24,
      total: { tokensIn: 0, tokensOut: 0, costUsd: 0, costKnown: false, estimatedCostUsd: 0, turnCount: 0 },
      byActor: [],
      readError: null,
    },
    readErrors: [],
  };
}

const EMPTY_USAGE_SUMMARY = {
  today: emptyRollup(),
  last7d: emptyRollup(),
  thisMonth: emptyRollup(),
  allTime: emptyRollup(),
};
function emptyRollup() {
  return {
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    costKnown: false,
    estimatedCostUsd: 0,
    turnCount: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReadKnownTurns: 0,
    cacheWriteKnownTurns: 0,
    costKnownTurns: 0,
  };
}

interface Handlers {
  groups?: unknown;
  issues?: unknown;
  snapshot?: unknown;
  usageSummary?: unknown;
  usageSeries?: unknown;
  events?: unknown;
  onArchivePost?: (body: unknown) => void;
}

function installFetch(h: Handlers = {}): void {
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/archive') && init?.method === 'POST') {
      h.onArchivePost?.(JSON.parse(String(init.body)));
      return Promise.resolve(jsonResponse({ ok: true, archived: true, archivedAt: '2026-08-02T00:00:00.000Z' }));
    }
    if (url.includes('/api/runtime-board/groups'))
      return Promise.resolve(jsonResponse(h.groups ?? { groups: [groupItem()] }));
    if (url.includes('/api/runtime-board/issues')) return Promise.resolve(jsonResponse(h.issues ?? EMPTY_ISSUES));
    if (url.includes('/api/runtime-board/usage/summary'))
      return Promise.resolve(jsonResponse(h.usageSummary ?? EMPTY_USAGE_SUMMARY));
    if (url.includes('/api/runtime-board/usage/series')) return Promise.resolve(jsonResponse(h.usageSeries ?? []));
    if (url.includes('/api/runtime-board/events')) return Promise.resolve(jsonResponse(h.events ?? EMPTY_EVENTS));
    if (url.includes('/api/runtime-board/snapshot'))
      return Promise.resolve(jsonResponse(h.snapshot ?? emptySnapshot()));
    return Promise.resolve(jsonResponse({}));
  }) as unknown as typeof fetch;
}

function RouteSnoop() {
  const loc = useLocation();
  return <div data-testid="route">{loc.pathname + loc.search}</div>;
}

function renderPage(id = 'feed_intel') {
  return render(
    <MemoryRouter initialEntries={[`/groups/${id}`]}>
      <Routes>
        <Route path="/groups/:id" element={<GroupDetailPage />} />
        <Route path="*" element={<RouteSnoop />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('GroupDetailPage identity header', () => {
  it('renders name, category label, session/container counts and the route summary', async () => {
    installFetch({ groups: { groups: [groupItem()] } });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.getByText('general QA')).toBeInTheDocument();
    expect(screen.getByText(/共 12 个会话/)).toBeInTheDocument();
    expect(screen.getByText('claude-opus-5，绑定 1 个话题')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '智能体' })).toHaveAttribute('href', '/groups');
  });

  it('says the route configuration is invalid in the header and explains why in a notice', async () => {
    installFetch({
      groups: {
        groups: [
          groupItem({
            modelRoutes: [],
            provider: 'unconfigured',
            boundChannels: 2,
            routeError: { reason: 'missing-api-outlet', routeId: 'zenmux' },
          }),
        ],
      },
    });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.getByText('路由配置无效，绑定 2 个话题')).toBeInTheDocument();
    const notice = document.querySelector('[data-route-error="missing-api-outlet"]')!;
    expect(notice).toHaveAttribute('data-notice', 'warn');
    expect(notice).toHaveTextContent('路由配置无效');
    expect(notice).toHaveTextContent('路由 zenmux 用的是 api-key 渠道，但没有选出口。');
    expect(notice.querySelector('button')).toBeNull();
    expect(screen.getByRole('link', { name: '编辑配置' })).toBeInTheDocument();
  });

  it('falls back to the general sentence for a reason this build does not know', async () => {
    installFetch({
      groups: { groups: [groupItem({ modelRoutes: [], routeError: { reason: 'brand-new-rule', routeId: 'x' } })] },
    });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(document.querySelector('[data-route-error="brand-new-rule"]')).toHaveTextContent(
      '保存的路由配置无法读取，请在编辑配置里检查后重新保存。',
    );
  });

  it('shows no route notice for a group whose routes resolve', async () => {
    installFetch({ groups: { groups: [groupItem({ routeError: null })] } });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(document.querySelector('[data-route-error]')).toBeNull();
  });

  it('shows the data-group-archived contract and archived badge for an archived group, with a 解除归档 action', async () => {
    installFetch({ groups: { groups: [groupItem({ archivedAt: '2026-07-20T00:00:00.000Z' })] } });
    renderPage();
    await screen.findByText('Feed Intel');
    const root = document.querySelector('[data-lens="group-detail"]');
    expect(root).toHaveAttribute('data-group-archived', 'true');
    expect(screen.getByText(/^2026.* 归档$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /解除归档/ })).toBeInTheDocument();
  });

  it('marks data-group-archived=false for an active group and offers 归档此智能体', async () => {
    installFetch({ groups: { groups: [groupItem()] } });
    renderPage();
    await screen.findByText('Feed Intel');
    const root = document.querySelector('[data-lens="group-detail"]');
    expect(root).toHaveAttribute('data-group-archived', 'false');
    expect(screen.getByRole('button', { name: /归档此智能体/ })).toBeInTheDocument();
  });

  it('links 修改配置 to the agent config view', async () => {
    installFetch({ groups: { groups: [groupItem()] } });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.getByRole('link', { name: '编辑配置' })).toHaveAttribute('href', '/groups/feed_intel/config');
  });

  it('posts to the archive write endpoint and refreshes on click', async () => {
    let posted: unknown = null;
    installFetch({ groups: { groups: [groupItem()] }, onArchivePost: (body) => (posted = body) });
    renderPage();
    await screen.findByText('Feed Intel');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /归档此智能体/ }));
    await waitFor(() => expect(posted).toEqual({ archived: true }));
  });

  it('updates detail and shared-row copy after a locale change without refetching or posting', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      issues: {
        issues: [
          {
            issueKey: 'issue-i18n',
            keyVersion: 1,
            title: '旧标题',
            diagnosis: '旧诊断',
            peakSeverity: 'error',
            latestSeverity: 'error',
            state: 'firing',
            stateReason: 'unresolved_failure',
            occurrenceCount: 1,
            firstSeenAt: '2026-08-01T00:00:00.000Z',
            lastSeenAt: '2026-08-02T00:00:00.000Z',
            latestEventId: 'evt-i18n',
            affectedAgentGroupIds: ['feed_intel'],
            affectedSessionIds: ['sess-i18n'],
            affectedTaskIds: [],
            stages: [],
            latestSuccessfulOutcome: null,
            nextStep: null,
            silencedUntil: null,
            silencedReason: null,
            occurrences: [],
            titleMessage: { key: 'problems.title', params: {} },
            diagnosisMessage: { key: 'problems.loading', params: {} },
          },
        ],
        routineEventCount: 0,
        complete: true,
        scannedEventCount: 1,
        resolvedIssueKey: null,
      },
      snapshot: emptySnapshot([
        {
          id: 'sess-i18n',
          agentGroupId: 'feed_intel',
          channelType: 'telegram',
          heartbeat: { exists: true, mtime: '2026-08-01T00:00:00.000Z', stale: false },
        },
      ]),
    });
    renderPage();
    await screen.findByRole('heading', { name: '该智能体的问题' });
    const requestCount = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;

    await webI18n.changeLanguage('en');

    expect(await screen.findByRole('heading', { name: 'Problems on this agent' })).toBeInTheDocument();
    expect(screen.getByText('Problems')).toBeInTheDocument();
    expect(screen.getByText('1 session')).toBeInTheDocument();
    expect(screen.getByText('Channel: Telegram')).toBeInTheDocument();
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(requestCount);
  });

  it('shows a quiet not-found state for an unknown agent id', async () => {
    installFetch({ groups: { groups: [] } });
    renderPage('does-not-exist');
    expect(await screen.findByText(/这个智能体不存在/)).toBeInTheDocument();
  });
});

describe('GroupDetailPage issues section', () => {
  function issue(over: Record<string, unknown> = {}) {
    return {
      issueKey: 'issue-v1-feed',
      keyVersion: 1,
      title: 'MCP 工具调用失败',
      diagnosis: '工具连续报错',
      impact: '本智能体回复延迟',
      recommendation: '检查工具凭据',
      peakSeverity: 'error',
      latestSeverity: 'error',
      state: 'firing',
      stateReason: 'unresolved_failure',
      occurrenceCount: 4,
      firstSeenAt: '2026-08-01T00:00:00.000Z',
      lastSeenAt: '2026-08-02T00:00:00.000Z',
      latestEventId: 'evt-9',
      affectedAgentGroupIds: ['feed_intel'],
      affectedSessionIds: ['sess-a', 'sess-b'],
      affectedTaskIds: [],
      stages: [],
      latestSuccessfulOutcome: null,
      nextStep: '重新授权工具',
      silencedUntil: null,
      silencedReason: null,
      occurrences: [],
      ...over,
    };
  }

  it('renders a quiet no-issues line when there are no firing/silenced issues', async () => {
    installFetch({ groups: { groups: [groupItem()] }, issues: EMPTY_ISSUES });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.getByText(/该智能体目前没有持续发生或被静默的问题/)).toBeInTheDocument();
  });

  it('lists firing/silenced issues but excludes routine, and jumps into the scoped problem detail on click', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      issues: {
        issues: [issue(), issue({ issueKey: 'issue-routine', state: 'routine', title: '常规活动' })],
        routineEventCount: 1,
        complete: true,
        scannedEventCount: 5,
        resolvedIssueKey: null,
      },
    });
    renderPage();
    await screen.findByText('MCP 工具调用失败');
    expect(screen.queryByText('常规活动')).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByText('MCP 工具调用失败'));
    const route = await screen.findByTestId('route');
    expect(route).toHaveTextContent('/problems/issue-v1-feed');
    expect(route).toHaveTextContent('filter.agentGroup=feed_intel');
  });
});

describe('GroupDetailPage sessions section', () => {
  it('renders sessions scoped to this agent, worst-health first, and navigates to /sessions/:id on click', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      snapshot: emptySnapshot([
        {
          id: 'sess-idle',
          agentGroupId: 'feed_intel',
          healthStatus: 'idle',
          heartbeat: { exists: false, mtime: null, stale: false },
        },
        {
          id: 'sess-error',
          agentGroupId: 'feed_intel',
          healthStatus: 'error',
          lastError: '工具超时',
          heartbeat: { exists: false, mtime: null, stale: false },
        },
        {
          id: 'sess-other-agent',
          agentGroupId: 'another_group',
          healthStatus: 'error',
          heartbeat: { exists: false, mtime: null, stale: false },
        },
      ]),
    });
    renderPage();
    await screen.findByText('Feed Intel');
    const rows = await screen.findAllByRole('button', { name: /sess-/ });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute('data-session-id', 'sess-error');

    const user = userEvent.setup();
    await user.click(rows[0]);
    const route = await screen.findByTestId('route');
    expect(route).toHaveTextContent('/sessions/sess-error');
  });

  it('shows a quiet empty state when the agent has no active sessions', async () => {
    installFetch({ groups: { groups: [groupItem()] }, snapshot: emptySnapshot([]) });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(await screen.findByText(/这个智能体还没有活动会话/)).toBeInTheDocument();
  });
});

describe('GroupDetailPage usage summary', () => {
  it('renders a chart-free 7-day usage summary summed from the usage-lens series', async () => {
    const window = usageWindow('day', Date.now());
    const buckets = enumerateBuckets('day', window.from, window.to);
    const last7 = buckets.slice(-7);
    installFetch({
      groups: { groups: [groupItem()] },
      usageSeries: [
        {
          bucket: last7[last7.length - 1],
          key: 'feed_intel',
          tokensIn: 1000,
          tokensOut: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheReadKnownTurns: 0,
          cacheWriteKnownTurns: 0,
          costUsd: 0.12,
          costKnownTurns: 3,
          estimatedCostUsd: 0,
          turns: 3,
        },
        {
          bucket: buckets[0],
          key: 'feed_intel',
          tokensIn: 9999,
          tokensOut: 9999,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheReadKnownTurns: 0,
          cacheWriteKnownTurns: 0,
          costUsd: 9,
          costKnownTurns: 9,
          estimatedCostUsd: 0,
          turns: 9,
        },
      ],
    });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(await screen.findByText('近 7 日用量')).toBeInTheDocument();
    expect(await screen.findByText('1.5K')).toBeInTheDocument();
    expect(document.querySelector('[data-usage-chart]')).not.toBeInTheDocument();
  });

  it('shows a quiet empty state when there is no usage in the last 7 days', async () => {
    installFetch({ groups: { groups: [groupItem()] }, usageSeries: [] });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(await screen.findByText(/近 7 日没有用量记录/)).toBeInTheDocument();
  });
});

describe('GroupDetailPage retired review section', () => {
  it('no longer shows recent session reviews or reads review events', async () => {
    installFetch({ groups: { groups: [groupItem()] } });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(document.querySelector('[data-group-section="outcomes"]')).toBeNull();
    expect(screen.queryByText('最近复盘成果')).toBeNull();
    const urls = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes('/api/runtime-board/events'))).toBe(false);
  });
});

describe('GroupDetail runtime domain four-language updates', () => {
  it('keeps agent, sessions and request state mounted across locale changes', async () => {
    const { default: i18next } = await import('i18next');
    const { I18nextProvider } = await import('react-i18next');
    const { act } = await import('@testing-library/react');
    const { runtimeResources } = await import('../../../../src/shared/i18n/runtime-copy');
    const { translationResources } = await import('../../../../src/shared/i18n/resources');
    const engine = i18next.createInstance();
    await engine.init({
      resources: { ...translationResources, 'zh-HK': runtimeResources['zh-HK'], ja: runtimeResources.ja },
      lng: 'zh-CN',
      fallbackLng: 'zh-CN',
    });
    installFetch({
      groups: { groups: [groupItem()] },
      snapshot: emptySnapshot(
        ['idle', 'running', 'stuck'].map((healthStatus) => ({
          id: 'session/' + healthStatus,
          agentGroupId: 'feed_intel',
          healthStatus,
          channelType: 'telegram',
          heartbeat: { exists: false, mtime: null, stale: false },
        })),
      ),
    });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter initialEntries={['/groups/feed_intel']}>
          <Routes>
            <Route path="/groups/:id" element={<GroupDetailPage />} />
          </Routes>
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('Feed Intel');
    const sessions = document.querySelector('[data-group-section="sessions"]');
    const sessionNodes = Array.from(sessions!.querySelectorAll('[data-session-id]'));
    expect(sessionNodes.map((node) => node.getAttribute('data-health-status')).sort()).toEqual([
      'idle',
      'running',
      'stuck',
    ]);
    const requests = vi.mocked(globalThis.fetch).mock.calls.length;
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN']) {
      await act(() => engine.changeLanguage(locale));
      expect(Array.from(sessions!.querySelectorAll('[data-session-id]'))).toEqual(sessionNodes);
      expect(sessions!.querySelector('[data-session-id="session/stuck"]')).toHaveAttribute('data-alarm', 'true');
      expect(screen.getByText('Feed Intel')).toBeInTheDocument();
      expect(screen.getByText('Feed Intel')).toBeInTheDocument();
      expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(requests);
    }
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

describe('GroupDetailPage four-language resource slice', () => {
  it.each([0, 1, 2, 12003])(
    'renders session health counts and recorded zero estimated cost for total=%i',
    async (sessions) => {
      const engine = await fourLanguageEngine();
      const bucket = enumerateBuckets('day', usageWindow('day', Date.now()).from, usageWindow('day', Date.now()).to).at(
        -1,
      )!;
      const running = Math.min(sessions, 2);
      installFetch({
        groups: { groups: [groupItem({ sessions, name: 'Demo 智能體 <alpha>' })] },
        snapshot: emptySnapshot(
          Array.from({ length: running }, (_, i) => ({
            id: `demo-${i}`,
            agentGroupId: 'feed_intel',
            channelType: 'test',
            healthStatus: 'running',
            heartbeat: { exists: true, mtime: new Date().toISOString(), stale: false },
            container: { running: true },
          })),
        ),
        usageSeries: [
          {
            bucket,
            key: 'feed_intel',
            tokensIn: 0,
            tokensOut: 0,
            costUsd: 0,
            costKnownTurns: 1,
            estimatedCostUsd: 0,
            turns: 1,
          },
        ],
      });
      render(
        <I18nextProvider i18n={engine}>
          <MemoryRouter initialEntries={['/groups/feed_intel']}>
            <Routes>
              <Route path="/groups/:id" element={<GroupDetailPage />} />
            </Routes>
          </MemoryRouter>
        </I18nextProvider>,
      );
      await screen.findByText('全部来自接口返回的实际费用');
      const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
      const requests = fetchMock.mock.calls.length;
      const n = new Intl.NumberFormat('en').format(sessions);
      for (const [locale, recorded, config, count] of [
        [
          'zh-CN',
          '全部来自接口返回的实际费用',
          '编辑配置',
          running ? `共 ${n} 个会话，${running} 个运行中` : `共 ${n} 个会话，当前无运行中会话`,
        ],
        [
          'en',
          'All from the cost the API returned',
          'Edit configuration',
          running
            ? `${n} ${sessions === 1 ? 'session' : 'sessions'} in all, ${running} running`
            : `${n} ${sessions === 1 ? 'session' : 'sessions'} in all, none running`,
        ],
        [
          'zh-HK',
          '全部來自介面返回的實際費用',
          '編輯設定',
          running ? `共 ${n} 個會話，${running} 個運行中` : `共 ${n} 個會話，目前沒有運行中的會話`,
        ],
        [
          'ja',
          'すべてAPIが返した実際の費用',
          '設定を編集',
          running ? `全${n}件のセッション、${running}件実行中` : `全${n}件のセッション、実行中のものなし`,
        ],
      ]) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByText(recorded)).toBeInTheDocument();
        expect(screen.getByText(count)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: config })).toHaveAttribute('href', '/groups/feed_intel/config');
        expect(screen.getByText('Demo 智能體 <alpha>')).toBeInTheDocument();
        expect(screen.getByText('Demo 智能體 <alpha>')).toBeInTheDocument();
        expect(fetchMock.mock.calls).toHaveLength(requests);
      }
    },
  );

  it('re-renders an unconfirmed archive result without another request', async () => {
    const engine = await fourLanguageEngine();
    installFetch();
    const baseFetch = globalThis.fetch;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/archive')
        ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'demo_failure' }) } as Response)
        : baseFetch(input, init),
    );
    globalThis.fetch = fetchMock;
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter initialEntries={['/groups/feed_intel']}>
          <Routes>
            <Route path="/groups/:id" element={<GroupDetailPage />} />
          </Routes>
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('Feed Intel');
    await userEvent.click(screen.getByRole('button', { name: '归档此智能体' }));
    await screen.findByText(/尚无法确认/);
    const requests = fetchMock.mock.calls.length;
    for (const [locale, shell] of [
      ['zh-CN', '尚无法确认'],
      ['en', 'Archiving of agent feed_intel could not be confirmed'],
      ['zh-HK', '尚未能確認'],
      ['ja', 'アーカイブ結果を確認できませんでした'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByText(new RegExp(shell))).not.toHaveTextContent('demo_failure');
      expect(fetchMock.mock.calls).toHaveLength(requests);
    }
  });
});

describe('GroupDetailPage semantic archive failures', () => {
  it.each([true, false])(
    'keeps the actual requested archived=%s action through four-language error changes and retry',
    async (requestedArchived) => {
      const engine = await fourLanguageEngine();
      installFetch({
        groups: {
          groups: [
            groupItem({
              name: 'Demo 智能體 <alpha>',
              archivedAt: requestedArchived ? null : '2026-01-01T00:00:00.000Z',
            }),
          ],
        },
      });
      const baseFetch = globalThis.fetch;
      const failure = productFailure(requestedArchived ? 'group_archive_failed' : 'group_unarchive_failed', {
        group: 'feed_intel',
      });
      const writes: unknown[] = [];
      let rejectWrite!: (error: Error) => void;
      const pending = new Promise<Response>((_resolve, reject) => {
        rejectWrite = reject;
      });
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/archive') && init?.method === 'POST') {
          writes.push(JSON.parse(String(init.body)));
          return writes.length === 1
            ? Promise.resolve({
                ok: false,
                status: 500,
                json: async () => ({
                  ok: false,
                  error: 'private SQL sentence',
                  errorCode: failure.code,
                  errorMessage: failure.message,
                }),
              } as Response)
            : pending;
        }
        return baseFetch(input, init);
      });
      globalThis.fetch = fetchMock;
      render(
        <I18nextProvider i18n={engine}>
          <MemoryRouter initialEntries={['/groups/feed_intel']}>
            <Routes>
              <Route path="/groups/:id" element={<GroupDetailPage />} />
            </Routes>
          </MemoryRouter>
        </I18nextProvider>,
      );
      await screen.findByText('Demo 智能體 <alpha>');
      const toggle = () => document.querySelector<HTMLButtonElement>('[data-group-archive-toggle]')!;
      fireEvent.click(toggle());
      await screen.findByText(requestedArchived ? /归档失败/ : /解除归档失败/);
      const requests = fetchMock.mock.calls.length;
      const texts = requestedArchived
        ? ['归档失败', 'could not be archived', '未能封存智能體', 'アーカイブできませんでした']
        : ['解除归档失败', 'could not be restored from archive', '未能取消智能體', 'アーカイブを解除できませんでした'];
      for (const [i, locale] of ['zh-CN', 'en', 'zh-HK', 'ja'].entries()) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByText(new RegExp(texts[i]))).not.toHaveTextContent('private SQL');
        expect(screen.getByText(new RegExp(texts[i]))).toHaveTextContent('feed_intel');
        expect(screen.getByText('Demo 智能體 <alpha>')).toBeInTheDocument();
        expect(screen.getByText('Demo 智能體 <alpha>')).toBeInTheDocument();
        expect(fetchMock.mock.calls).toHaveLength(requests);
      }
      fireEvent.click(toggle());
      for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
        await act(() => engine.changeLanguage(locale));
        expect(toggle()).toBeDisabled();
        expect(writes).toEqual([{ archived: requestedArchived }, { archived: requestedArchived }]);
      }
      await act(async () => rejectWrite(new Error('private transport text')));
      const unknownTexts = requestedArchived
        ? [
            '尚无法确认',
            'Archiving of agent feed_intel could not be confirmed',
            '尚未能確認',
            'アーカイブ結果を確認できませんでした',
          ]
        : [
            '尚无法确认',
            'Restoring agent feed_intel from archive could not be confirmed',
            '尚未能確認',
            'アーカイブ解除結果を確認できませんでした',
          ];
      for (const [i, locale] of ['zh-CN', 'en', 'zh-HK', 'ja'].entries()) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByText(new RegExp(unknownTexts[i]))).not.toHaveTextContent('private transport');
        expect(writes).toHaveLength(2);
      }
    },
  );
});

it('renders an already visible structured usage failure in all four languages without refetch or POST', async () => {
  const engine = await fourLanguageEngine();
  installFetch();
  const original = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input, init) =>
    String(input).includes('/usage/') ? Promise.reject(new Error('private usage diagnostic')) : original(input, init),
  );
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/groups/feed_intel']}>
        <Routes>
          <Route path="/groups/:id" element={<GroupDetailPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await screen.findByText(productErrorResources['zh-CN'].translation.productError.usageSummaryReadFailed);
  const requests = vi.mocked(fetch).mock.calls.length;
  for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(
      screen.getByText(productErrorResources[locale].translation.productError.usageSummaryReadFailed),
    ).toBeInTheDocument();
    expect(screen.queryByText(/private usage diagnostic/)).toBeNull();
    expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
  }
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
});
