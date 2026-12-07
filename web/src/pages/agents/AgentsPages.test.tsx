import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { AgentRunRow, AgentRunsResponse } from '../../../../src/shared/contracts/shared/agent-runs-wire';
import AgentsLayout, { AgentHome } from './AgentsLayout';
import AgentConversationPage from './AgentConversationPage';
import AgentRunsPage from './AgentRunsPage';
import AgentRunPage from './AgentRunPage';

const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * 60 * 60 * 1000).toISOString();

function response(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function sessionRow(
  id: string,
  agentGroupId: string,
  displayName: string,
  channelType: string | null,
  lastActive: string,
) {
  return {
    id,
    agentGroupId,
    displayName,
    sessionName: displayName,
    topicName: null,
    channelType,
    containerStatus: 'stopped',
    healthStatus: 'idle',
    health: {},
    lastActive,
    lastError: null,
    heartbeat: { exists: true, mtime: null, stale: false },
  };
}

const SNAPSHOT = {
  generatedAt: new Date(NOW).toISOString(),
  schemaVersion: 2,
  view: 'shell',
  entities: {
    agentGroups: [
      { id: 'grp-a', name: '修史官', folder: 'a', archived: false },
      { id: 'grp-b', name: '审计官', folder: 'b', archived: false },
      { id: 'grp-c', name: '昭和史', folder: 'c', archived: false },
      { id: 'grp-old', name: '旧课', folder: 'old', archived: false },
    ],
    sessions: [
      { ...sessionRow('sess-a', 'grp-a', '修史群', 'telegram', ago(1)), healthStatus: 'running' },
      sessionRow('sess-a-bg', 'grp-a', 'isolated', null, ago(2)),
      sessionRow('sess-b-bg', 'grp-b', 'audit', 'auditor', ago(3)),
      sessionRow('sess-c', 'grp-c', '昭和史', 'telegram', ago(30)),
      sessionRow('sess-old', 'grp-old', '旧课', 'telegram', ago(24 * 40)),
    ],
  },
  taskLabels: {},
  taskRefs: {},
  summary: {
    incidents: { info: 0, warn: 0, error: 0, critical: 0 },
    sessions: { running: 1, idle: 0, stuck: 0, error: 0, dormant: 0, active: 1, attention: 0, total: 5 },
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

const ISSUE = {
  issueKey: 'issue-v1-delivery',
  keyVersion: 1,
  title: '消息投递失败，正在重试',
  diagnosis: '',
  impact: null,
  recommendation: null,
  peakSeverity: 'error',
  latestSeverity: 'error',
  state: 'firing',
  stateReason: 'unresolved_failure',
  occurrenceCount: 14,
  occurrenceCountsByAgentGroup: [],
  firstSeenAt: ago(2),
  lastSeenAt: ago(0.1),
  latestEventId: 'evt-1',
  affectedAgentGroupIds: ['grp-a'],
  activeAgentGroupIds: ['grp-a'],
  affectedSessionIds: ['sess-a'],
  affectedTaskIds: [],
  stages: [],
  latestSuccessfulOutcome: null,
  occurrences: [],
};

function run(over: Partial<AgentRunRow> & { id: string }): AgentRunRow {
  const [sessionId, taskId = null] = over.id.split('/');
  return {
    sessionId,
    taskId,
    seriesId: null,
    startedAt: ago(1),
    endedAt: ago(0.9),
    source: { kind: 'scheduled', title: '每日史料整理', fromSessionId: null, fromSessionName: null },
    status: 'succeeded',
    failureReason: null,
    currentStep: null,
    turns: 11,
    durationMs: 133_000,
    costUsd: 0.31,
    costEstimated: false,
    soul: null,
    ...over,
  };
}

function runsResponse(over: Partial<AgentRunsResponse> = {}): AgentRunsResponse {
  return {
    agentGroupId: 'grp-a',
    windowDays: 30,
    counts: { all: 5, failed: 1, running: 1 },
    sources: [{ key: 'series-1', label: '每日史料整理', count: 3 }],
    rows: [
      run({ id: 'sess-a-bg/task-3', status: 'running', currentStep: 'chronicle_search', endedAt: null }),
      run({
        id: 'sess-a-bg/task-2',
        status: 'failed',
        failureReason: '工具超时',
        source: { kind: 'from-conversation', title: '词条补出处', fromSessionId: 'sess-a', fromSessionName: '修史群' },
      }),
      run({ id: 'sess-a/task-1' }),
    ],
    nextBefore: 'cursor-1',
    remaining: 2,
    soulQuota: null,
    nextScheduled: { title: '每日史料整理', at: ago(-2) },
    readErrors: [],
    ...over,
  };
}

const TASK_INBOUND = {
  id: 'task-1',
  seq: 1,
  kind: 'task',
  timestamp: ago(1),
  status: 'completed',
  content: JSON.stringify({ prompt: '把今天新收进史库的片段整理进词条' }),
  channel_type: null,
  series_id: 'series-1',
  recurrence: '0 22 * * *',
};

function turnsPage(sessionId: string) {
  const inbound = sessionId === 'sess-a' ? [TASK_INBOUND] : [];
  return {
    session: { id: sessionId, agentGroupId: 'grp-a' },
    totalTurns: inbound.length,
    turns: inbound.map((row, index) => ({
      number: index + 1,
      inbound: row,
      outbound: [],
      mergedInto: null,
      trace: { items: [], omittedItems: 0, partial: false },
      usage: [],
    })),
    standalone: [],
    processing: [],
    outboundTruncated: false,
    trace: { files: [], encryptedReasoning: 0, unbound: [], omittedUnbound: 0, readErrors: [] },
    hasMore: false,
    nextCursor: null,
    readErrors: [],
  };
}

function drawer(sessionId: string) {
  return {
    session: {
      id: sessionId,
      agentGroupId: 'grp-a',
      status: 'active',
      containerStatus: 'running',
      agentProvider: null,
      model: null,
      routeError: null,
      createdAt: '2026-04-27T08:00:00Z',
      lastActive: ago(1),
      sessionName: '修史群',
      topicName: null,
      channelType: 'telegram',
      conversationTurnCount: 214,
      todayTurnCount: 6,
      scheduledTurnCount: 0,
      todayScheduledTurnCount: 0,
    },
    processing: [{ message_id: 'm-1', status: 'processing', status_changed: ago(0.01) }],
    currentTool: { tool: 'chronicle_search', startedAt: ago(0.01), declaredTimeoutMs: null },
    outboundTruncated: false,
    recentInbound: [],
    recentOutbound: [],
    readErrors: [],
  };
}

let runs: (url: string) => AgentRunsResponse = () => runsResponse();

function stubFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/runtime-board/snapshot?view=shell') return response(SNAPSHOT);
    if (url.startsWith('/api/runtime-board/agent-groups/')) return response(runs(url));
    if (url.startsWith('/api/runtime-board/issues')) {
      const firing = url.includes('sessionId=sess-a') || url.includes('states=firing');
      return response({
        issues: firing ? [ISSUE] : [],
        ownerFacet: [],
        routineEventCount: 0,
        complete: true,
        scannedEventCount: 1,
        resolvedIssueKey: null,
      });
    }
    if (url.startsWith('/api/runtime-board/events')) return response({ events: [], hasMore: false, nextSince: null });
    if (url.startsWith('/api/runtime-board/groups')) return response({ groups: [] });
    if (url.startsWith('/api/runtime-board/group-configs')) return response({ groups: [] });
    if (url === '/api/runtime-board/snapshot')
      return response({ ...SNAPSHOT, entities: { ...SNAPSHOT.entities, tasks: [] } });
    const sessionId = /\/sessions\/([^/?]+)/.exec(url)?.[1] ?? '';
    if (url.includes('/turns')) return response(turnsPage(sessionId));
    if (url.includes('/usage'))
      return response({
        turns: [],
        hasMore: false,
        nextCursor: null,
        total: { tokensIn: 0, tokensOut: 0, costUsd: 1.5, costEstimated: false, turnCount: 1 },
        readError: null,
      });
    return response(drawer(sessionId));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function RouteSnoop() {
  const location = useLocation();
  return <div data-testid="route">{location.pathname + location.search}</div>;
}

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/agents" element={<AgentsLayout />}>
          <Route path=":groupId" element={<AgentHome />} />
          <Route path=":groupId/sessions/:sessionId" element={<AgentConversationPage />} />
          <Route path=":groupId/runs" element={<AgentRunsPage />} />
          <Route path=":groupId/runs/:sessionId/:taskId?" element={<AgentRunPage />} />
        </Route>
      </Routes>
      <RouteSnoop />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  runs = () => runsResponse();
  window.localStorage.removeItem('nanoclaw.agents.infoPanel');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the agents column', () => {
  it('lists recent agents with their conversations and background runs, and keeps older ones folded', async () => {
    stubFetch();
    renderAt('/agents/grp-a/sessions/sess-a');
    const nav = await screen.findByRole('navigation', { name: '智能体' });
    await within(nav).findByText('修史官');
    expect(within(nav).getByText('1 个运行中')).toBeInTheDocument();
    const current = within(nav).getByRole('link', { name: /修史群/ });
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current.className).toContain('bg-nav-current');
    expect(current.className).not.toContain('bg-item-current');
    const background = within(nav).getByRole('link', { name: /后台运行/ });
    expect(background).toHaveAttribute('href', '/agents/grp-a/runs');
    await waitFor(() => expect(background).toHaveTextContent('5'));
    expect(within(nav).getByRole('link', { name: /审计官/ })).toHaveAttribute('href', '/agents/grp-b/runs');
    expect(within(nav).getByRole('link', { name: /昭和史/ })).toHaveAttribute('href', '/agents/grp-c/sessions/sess-c');
    await waitFor(() => expect(nav.querySelector('[data-agent-status="issue"]')).not.toBeNull());
    const older = within(nav).getByRole('button', { name: /更早/ });
    expect(older).toHaveTextContent('1 个，14 天没有活动');
    expect(within(nav).queryByText('旧课')).toBeNull();
    await userEvent.click(older);
    expect(within(nav).getByText('旧课')).toBeInTheDocument();
  });

  it('finds an agent by a conversation name', async () => {
    stubFetch();
    renderAt('/agents/grp-c/sessions/sess-c');
    const nav = await screen.findByRole('navigation', { name: '智能体' });
    await within(nav).findByText('修史官');
    await userEvent.type(within(nav).getByRole('searchbox'), '修史群');
    expect(within(nav).queryByText('审计官')).toBeNull();
    expect(within(nav).getByRole('link', { name: /修史群/ })).toBeInTheDocument();
  });

  it('opens an agent at its latest conversation, or at its runs when it has none', async () => {
    stubFetch();
    renderAt('/agents/grp-b');
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('/agents/grp-b/runs'));
  });
});

describe('a conversation', () => {
  it('heads the page with the agent, the conversation and what it is doing, and flags its firing problem', async () => {
    stubFetch();
    renderAt('/agents/grp-a/sessions/sess-a');
    const header = await screen.findByRole('heading', { level: 1, name: '修史群' });
    const bar = header.closest('header') as HTMLElement;
    expect(bar).toHaveTextContent('修史官');
    expect(bar).toHaveTextContent('telegram');
    await waitFor(() => expect(bar).toHaveTextContent('运行中，正在调用 chronicle_search'));
    const banner = await screen.findByRole('status');
    expect(banner).toHaveTextContent('消息投递失败，正在重试，已 14 次');
    expect(within(banner).getAllByRole('link')[0]).toHaveAttribute(
      'href',
      '/problems/issue-v1-delivery?filter.session=sess-a',
    );
  });

  it('opens the info column on request and remembers it', async () => {
    stubFetch();
    const first = renderAt('/agents/grp-a/sessions/sess-a');
    await screen.findByRole('heading', { level: 1, name: '修史群' });
    expect(screen.queryByRole('complementary', { name: '信息' })).toBeNull();
    const toggle = screen.getAllByRole('button', { name: '信息' })[0];
    await userEvent.click(toggle);
    const panel = screen.getByRole('complementary', { name: '信息' });
    expect(within(panel).getByRole('link', { name: '编辑配置' })).toHaveAttribute('href', '/groups/grp-a/config');
    await waitFor(() => expect(panel).toHaveTextContent('214 轮，今天 6 轮'));
    expect(panel).toHaveTextContent('2026-04-27');
    expect(window.localStorage.getItem('nanoclaw.agents.infoPanel')).toBe('open');
    first.unmount();
    renderAt('/agents/grp-a/sessions/sess-a');
    expect(await screen.findByRole('complementary', { name: '信息' })).toBeInTheDocument();
  });
});

describe('the runs table', () => {
  it('lists runs with source, result, turns, duration and cost, and loads earlier ones', async () => {
    const fetchMock = stubFetch();
    renderAt('/agents/grp-a/runs');
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows[0]).toHaveTextContent('开始来源结果轮数用时费用');
    expect(rows[1]).toHaveTextContent('运行中正在调用 chronicle_search');
    expect(rows[2]).toHaveTextContent('词条补出处修史群里派出');
    expect(rows[2]).toHaveTextContent('失败工具超时');
    expect(rows[3]).toHaveTextContent('每日史料整理定时任务');
    expect(rows[3]).toHaveTextContent('2 分 13 秒');
    expect(rows[3]).toHaveTextContent('$0.31');
    expect(within(rows[3]).getByRole('link')).toHaveAttribute('href', '/agents/grp-a/runs/sess-a/task-1');
    expect(screen.getByRole('button', { name: /全部.*5/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/最近 30 天 5 次/)).toBeInTheDocument();

    runs = (url) =>
      url.includes('before=cursor-1')
        ? runsResponse({ rows: [run({ id: 'sess-a/task-0' })], nextBefore: null, remaining: 0 })
        : runsResponse();
    await userEvent.click(screen.getByRole('button', { name: '加载更早的 2 次' }));
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(5));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('before=cursor-1'))).toBe(true);
  });

  it("shows Soul's wakes with why it was woken, what it read and what it decided", async () => {
    runs = () =>
      runsResponse({
        counts: { all: 2, sent: 1, 'not-sent': 1, failed: 0 },
        sources: [{ key: 'mail', label: null, count: 1 }],
        soulQuota: { sentToday: 2, limit: 5 },
        nextScheduled: null,
        nextBefore: null,
        remaining: 0,
        rows: [
          run({
            id: 'soul-s/wake-2',
            source: { kind: 'soul-wake', title: null, fromSessionId: null, fromSessionName: null },
            soul: {
              sources: [{ source: 'nmem-threads', count: 2, origins: { codex: 2 } }],
              decision: 'not-sent',
              judgement: {
                decision: 'not-sent',
                reason: 'not-urgent',
                note: '',
                basis: [],
                read: { 'nmem-thread': 2, 'nmem-memory': 4 },
                calls: [],
              },
              sent: 0,
              failureReason: null,
            },
          }),
        ],
      });
    stubFetch();
    renderAt('/agents/grp-a/runs');
    const table = await screen.findByRole('table');
    const row = within(table).getAllByRole('row')[1];
    expect(row).toHaveTextContent('nmem 同步了新会话Codex 2 段');
    expect(row).toHaveTextContent('nmem 会话 2 段、nmem 记忆 4 条');
    expect(row).toHaveTextContent('没发不急，留到摘要');
    expect(screen.getByRole('button', { name: /发了.*1/ })).toBeInTheDocument();
    expect(screen.getAllByText('今天已发 2 条，还剩 3 条').length).toBeGreaterThan(0);
  });

  it("starts another agent's table from all runs, not from the segment picked for Soul", async () => {
    runs = () =>
      runsResponse({
        counts: { all: 2, sent: 1, 'not-sent': 1, failed: 0 },
        soulQuota: { sentToday: 0, limit: 5 },
      });
    const fetchMock = stubFetch();
    renderAt('/agents/grp-a/runs');
    await userEvent.click(await screen.findByRole('button', { name: /发了.*1/ }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('grp-a/runs?segment=sent'))).toBe(true),
    );
    await userEvent.click(screen.getByRole('link', { name: /审计官/ }));
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('/agents/grp-b/runs'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/grp-b/runs?'))).toBe(true));
    const forB = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/grp-b/runs?'));
    expect(forB.every((url) => !url.includes('segment='))).toBe(true);
  });
});

describe('one run', () => {
  it('shows the task prompt, the run summary and where the result went', async () => {
    stubFetch();
    renderAt('/agents/grp-a/runs/sess-a/task-1');
    const title = await screen.findByRole('heading', { level: 1, name: '每日史料整理' });
    const header = title.closest('header') as HTMLElement;
    expect(within(header).getByRole('link', { name: '后台运行' })).toHaveAttribute('href', '/agents/grp-a/runs');
    expect(await screen.findByText('把今天新收进史库的片段整理进词条')).toBeInTheDocument();
    const end = await screen.findByText('运行结束，成功。');
    const line = end.closest('[data-run-end]') as HTMLElement;
    expect(within(line).getByRole('link', { name: /修史群/ })).toHaveAttribute('href', '/agents/grp-a/sessions/sess-a');
    expect(screen.getByRole('button', { name: /下一次/ })).toBeEnabled();
  });
});
