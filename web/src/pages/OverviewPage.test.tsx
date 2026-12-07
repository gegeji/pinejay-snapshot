import { exampleCardKey, registerExampleCard } from '../../../src/shared/contracts/__tests__/example-panel-card.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { panelModulesResponse, type PanelContribution } from '../../../src/shared/contracts/shared/panel';
import OverviewPage from './OverviewPage';

registerExampleCard();

vi.mock('../panel/registry', async (importOriginal) => {
  const registry = await importOriginal<typeof import('../panel/registry')>();
  return { ...registry, PANEL_COMPONENT_REGISTRY: {
    ...registry.PANEL_COMPONENT_REGISTRY,
    'wiki.overview-card': () => <div data-testid="wiki-card">示例卡片</div>,
  } };
});

afterEach(() => vi.restoreAllMocks());

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

const RECENTLY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

function groupItem(over: Record<string, unknown> = {}) {
  return {
    agentGroupId: 'feed_intel',
    name: 'Feed Intel',
    folder: 'qa_generic_feed_intel',
    createdAt: '2026-06-01T00:00:00.000Z',
    provider: 'claude',
    effort: null,
    hasConfigRow: true,
    boundChannels: 1,
    sessions: 12,
    activeSessions: 2,
    lastActive: RECENTLY,
    archivedAt: null,
    category: 'general-qa',
    ...over,
  };
}

const EMPTY_ISSUES = { issues: [], routineEventCount: 0, complete: true, scannedEventCount: 0, resolvedIssueKey: null };
const EMPTY_EVENTS = { events: [], hasMore: false, nextSince: null };
const UNSAMPLED_NOW = {
  sampledAt: null,
  containers: { running: null, list: null },
  resources: { hostRssMb: null, dbSizeMb: null, dataDirMb: null },
  sessions: { active: null, running: null },
  cost: { todayUsd: null, todayTokens: null },
};

function emptySnapshot(sessions: unknown[] = []) {
  return {
    generatedAt: '2026-08-02T00:00:00.000Z',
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
const EMPTY_USAGE_SUMMARY = {
  today: emptyRollup(),
  last7d: emptyRollup(),
  thisMonth: emptyRollup(),
  allTime: emptyRollup(),
};

interface Handlers {
  groups?: unknown;
  issues?: unknown;
  snapshot?: unknown;
  usageSeries?: unknown;
  incidentsEvents?: unknown;
  reviewEvents?: unknown;
  errorCount?: unknown;
  now?: unknown;
  failEvents?: boolean;
  modules?: PanelContribution[];
  failModules?: boolean;
}

function installFetch(h: Handlers = {}): void {
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/runtime-board/modules')) {
      if (h.failModules) return Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response);
      return Promise.resolve(jsonResponse(panelModulesResponse(h.modules ?? [])));
    }
    if (url.includes('/api/runtime-board/now')) return Promise.resolve(jsonResponse(h.now ?? UNSAMPLED_NOW));
    if (url.includes('/api/runtime-board/groups'))
      return Promise.resolve(jsonResponse(h.groups ?? { groups: [groupItem()] }));
    if (url.includes('/api/runtime-board/issues')) return Promise.resolve(jsonResponse(h.issues ?? EMPTY_ISSUES));
    if (url.includes('/api/runtime-board/usage/summary')) return Promise.resolve(jsonResponse(EMPTY_USAGE_SUMMARY));
    if (url.includes('/api/runtime-board/usage/series')) return Promise.resolve(jsonResponse(h.usageSeries ?? []));
    if (url.includes('/api/runtime-board/events')) {
      if (h.failEvents) return Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response);
      if (url.includes('count=1')) {
        const incidents = (h.incidentsEvents ?? EMPTY_EVENTS) as { events: Array<{ severity: string }> };
        const total = incidents.events.filter((event) => event.severity !== 'warn').length;
        return Promise.resolve(jsonResponse(h.errorCount ?? { ...EMPTY_EVENTS, total }));
      }
      const isReviewQuery = url.includes('kinds=');
      return Promise.resolve(
        jsonResponse(isReviewQuery ? (h.reviewEvents ?? EMPTY_EVENTS) : (h.incidentsEvents ?? EMPTY_EVENTS)),
      );
    }
    if (url.includes('/api/runtime-board/snapshot'))
      return Promise.resolve(jsonResponse(h.snapshot ?? emptySnapshot()));
    return Promise.resolve(jsonResponse({}));
  }) as unknown as typeof fetch;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <OverviewPage />
    </MemoryRouter>,
  );
}

const WIKI_CARD: PanelContribution = {
  id: 'wiki.overview',
  extensionId: 'wiki',
  slot: 'overview.card',
  component: exampleCardKey,
  titleKey: 'wiki.title',
  order: 100,
  size: 'l12',
};

describe('OverviewPage module cards', () => {
  it('puts an enabled module card at the top, above the system pulse', async () => {
    installFetch({ modules: [WIKI_CARD] });
    renderPage();
    const card = await screen.findByTestId('wiki-card');
    const pulse = await waitFor(() => {
      const section = document.querySelector('[data-overview-section="pulse"]');
      expect(section).not.toBeNull();
      return section as Element;
    });
    expect(document.querySelector('[data-panel-slot="overview.card"]')).toContainElement(card);
    expect(card.compareDocumentPosition(pulse) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no card and leaves no gap when the module is disabled', async () => {
    installFetch({ modules: [] });
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-overview-section="pulse"]')).not.toBeNull());
    expect(screen.queryByTestId('wiki-card')).toBeNull();
    expect(document.querySelector('[data-panel-slot]')).toBeNull();
  });

  it('keeps the core overview when the module list cannot be read', async () => {
    installFetch({ failModules: true });
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-overview-section="pulse"]')).not.toBeNull());
    expect(screen.queryByTestId('wiki-card')).toBeNull();
    expect(document.querySelector('[data-panel-slot]')).toBeNull();
  });
});

describe('OverviewPage group tiles — health tiering', () => {
  it('escalates to alert for a group affected by a firing issue', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      issues: {
        ...EMPTY_ISSUES,
        issues: [
          {
            issueKey: 'issue-1',
            keyVersion: 1,
            title: 'MCP 工具调用失败',
            diagnosis: '',
            impact: null,
            recommendation: null,
            peakSeverity: 'error',
            latestSeverity: 'error',
            state: 'firing',
            stateReason: 'unresolved_failure',
            occurrenceCount: 3,
            firstSeenAt: '2026-08-01T00:00:00.000Z',
            lastSeenAt: '2026-08-02T00:00:00.000Z',
            latestEventId: 'evt-1',
            affectedAgentGroupIds: ['feed_intel'],
            activeAgentGroupIds: ['feed_intel'],
            affectedSessionIds: [],
            affectedTaskIds: [],
            stages: [],
            latestSuccessfulOutcome: null,
            nextStep: null,
            silencedUntil: null,
            silencedReason: null,
            occurrences: [],
          },
        ],
      },
    });
    renderPage();
    const tile = await screen.findByText('Feed Intel');
    const root = tile.closest('[data-group-tile]');
    expect(root).toHaveAttribute('data-group-health', 'alert');
    expect(within(root as HTMLElement).getByText('有问题')).toBeInTheDocument();
    expect(root).toHaveClass('rounded-md', 'bg-surface', 'border-border');
    expect(root).not.toHaveClass('border-danger');
  });

  it('escalates to warn for a stuck/error session with no firing issue, without writing 空闲 anywhere on the tile', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      snapshot: emptySnapshot([
        {
          id: 'sess-a',
          agentGroupId: 'feed_intel',
          healthStatus: 'stuck',
          heartbeat: { exists: false, mtime: null, stale: false },
        },
      ]),
    });
    renderPage();
    const tile = await screen.findByText('Feed Intel');
    const root = tile.closest('[data-group-tile]') as HTMLElement;
    expect(root).toHaveAttribute('data-group-health', 'warn');
    expect(within(root).getByText('需关注')).toBeInTheDocument();
    expect(within(root).queryByText(/空闲/)).not.toBeInTheDocument();
  });

  it('stays quiet (idle) with no label text when nothing is wrong', async () => {
    installFetch({ groups: { groups: [groupItem()] } });
    renderPage();
    const tile = await screen.findByText('Feed Intel');
    const root = tile.closest('[data-group-tile]') as HTMLElement;
    expect(root).toHaveAttribute('data-group-health', 'idle');
    expect(root).toHaveClass('rounded-md', 'bg-surface', 'border-border');
    expect(root.querySelector('[data-status-dot],[data-status-tone]')).toBeNull();
    expect(within(root).queryByText('有问题')).not.toBeInTheDocument();
    expect(within(root).queryByText('需关注')).not.toBeInTheDocument();
  });
});

describe('OverviewPage group tiles — visibility filter', () => {
  it('never renders a tile for an archived group', async () => {
    installFetch({
      groups: {
        groups: [
          groupItem(),
          groupItem({ agentGroupId: 'dead_group', name: 'Dead Group', archivedAt: '2026-07-01T00:00:00.000Z' }),
        ],
      },
    });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.queryByText('Dead Group')).not.toBeInTheDocument();
  });

  it('never renders a tile for a group with no activity in the last 30 days', async () => {
    installFetch({
      groups: {
        groups: [
          groupItem(),
          groupItem({ agentGroupId: 'stale_group', name: 'Stale Group', lastActive: '2026-01-01T00:00:00.000Z' }),
        ],
      },
    });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.queryByText('Stale Group')).not.toBeInTheDocument();
  });

  it('renders no idle placeholder row for a group with no signal — the tile itself is the only trace', async () => {
    installFetch({ groups: { groups: [] } });
    renderPage();
    await screen.findByText('最近 24h 关键活动');
    expect(document.querySelector('[data-group-tile]')).not.toBeInTheDocument();
    expect(screen.queryByText(/空闲/)).not.toBeInTheDocument();
  });
});

describe('OverviewPage group tiles — category buckets', () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();
  const generic = (i: number) =>
    groupItem({
      agentGroupId: `qa_generic_${i}`,
      name: `Generic ${i}`,
      folder: `qa_generic_${i}`,
      lastActive: hoursAgo(i),
      category: 'general-qa',
    });

  it('renders buckets in admin, book QA, general QA, teaching order', async () => {
    installFetch({
      groups: {
        groups: [
          groupItem({ agentGroupId: 'course_x', name: 'Course X', folder: 'course_x', category: 'teaching' }),
          generic(1),
          groupItem({ agentGroupId: 'qa_book_x', name: 'Book X', folder: 'qa_book_x', category: 'book-qa' }),
          groupItem({ agentGroupId: 'soul_agent', name: 'Soul', folder: 'soul_agent', category: 'admin' }),
        ],
      },
    });
    renderPage();
    await screen.findByText('Soul');
    const order = [...document.querySelectorAll('[data-group-category]')].map((el) =>
      el.getAttribute('data-group-category'),
    );
    expect(order).toEqual(['admin', 'book-qa', 'general-qa', 'teaching']);
    expect(screen.getByRole('heading', { name: 'admin' })).toBeInTheDocument();
  });

  it('shows the five most recently active groups and folds the rest behind a toggle', async () => {
    installFetch({ groups: { groups: [7, 2, 5, 1, 6, 3, 4].map(generic) } });
    renderPage();
    await screen.findByText('Generic 1');
    const bucket = document.querySelector('[data-group-category="general-qa"]') as HTMLElement;
    const names = () =>
      [...bucket.querySelectorAll('[data-group-tile]')].map((el) => el.getAttribute('data-group-tile'));
    expect(names()).toEqual(['qa_generic_1', 'qa_generic_2', 'qa_generic_3', 'qa_generic_4', 'qa_generic_5']);

    const toggle = within(bucket).getByRole('button', { name: '展开其余 2 个' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(names()).toHaveLength(7);
    const collapse = within(bucket).getByRole('button', { name: '收起' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(collapse);
    expect(names()).toHaveLength(5);
  });

  it('renders no toggle when a bucket has five groups or fewer', async () => {
    installFetch({ groups: { groups: [1, 2, 3, 4, 5].map(generic) } });
    renderPage();
    await screen.findByText('Generic 5');
    const bucket = document.querySelector('[data-group-category="general-qa"]') as HTMLElement;
    expect(within(bucket).queryByRole('button', { name: /展开其余|收起/ })).not.toBeInTheDocument();
  });

  it('keeps a warn group visible even when it is past the first five', async () => {
    installFetch({
      groups: { groups: [1, 2, 3, 4, 5, 6, 7].map(generic) },
      snapshot: emptySnapshot([
        {
          id: 'sess-stuck',
          agentGroupId: 'qa_generic_7',
          healthStatus: 'stuck',
          heartbeat: { exists: false, mtime: null, stale: false },
        },
      ]),
    });
    renderPage();
    const tile = await screen.findByText('Generic 7');
    expect(tile.closest('[data-group-tile]')).toHaveAttribute('data-group-health', 'warn');
    expect(screen.queryByText('Generic 6')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '展开其余 1 个' })).toBeInTheDocument();
  });
});

describe('OverviewPage firing-issue strip', () => {
  it('renders nothing when there are zero firing issues', async () => {
    installFetch({ groups: { groups: [groupItem()] }, issues: EMPTY_ISSUES });
    renderPage();
    await screen.findByText('Feed Intel');
    expect(document.querySelector('[data-overview-section="firing-issues"]')).not.toBeInTheDocument();
  });

  it('renders one row per firing issue, linking to /issues?issue=<key>, when present', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      issues: {
        ...EMPTY_ISSUES,
        issues: [
          {
            issueKey: 'issue-1',
            keyVersion: 1,
            title: 'MCP 工具调用失败',
            diagnosis: '',
            impact: null,
            recommendation: null,
            peakSeverity: 'error',
            latestSeverity: 'error',
            state: 'firing',
            stateReason: 'unresolved_failure',
            occurrenceCount: 3,
            firstSeenAt: '2026-08-01T00:00:00.000Z',
            lastSeenAt: '2026-08-02T00:00:00.000Z',
            latestEventId: 'evt-1',
            affectedAgentGroupIds: ['feed_intel'],
            activeAgentGroupIds: ['feed_intel'],
            affectedSessionIds: [],
            affectedTaskIds: [],
            stages: [],
            latestSuccessfulOutcome: null,
            nextStep: null,
            silencedUntil: null,
            silencedReason: null,
            occurrences: [],
          },
        ],
      },
    });
    renderPage();
    expect(await screen.findByRole('heading', { name: /正在发生的问题/ })).toBeInTheDocument();
    expect(await screen.findByText('MCP 工具调用失败')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /查看详情/ })).toHaveAttribute('data-issue-key', 'issue-1');
  });
});

describe('OverviewPage board layout', () => {
  it('titles the page once, with no section line above it', async () => {
    installFetch();
    renderPage();
    await screen.findByText('Feed Intel');
    expect(screen.getAllByText('总览')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeInTheDocument();
  });

  it('puts the firing issues before the group tiles, with the count beside the heading', async () => {
    installFetch({
      groups: { groups: [groupItem()] },
      snapshot: {
        ...emptySnapshot(),
        entities: { agentGroups: [{ id: 'feed_intel', name: 'Feed Intel' }], sessions: [], tasks: [] },
      },
      issues: {
        ...EMPTY_ISSUES,
        issues: [
          {
            issueKey: 'issue-1',
            keyVersion: 1,
            title: 'MCP 工具调用失败',
            diagnosis: '',
            impact: null,
            recommendation: null,
            peakSeverity: 'error',
            latestSeverity: 'error',
            state: 'firing',
            stateReason: 'unresolved_failure',
            occurrenceCount: 3,
            firstSeenAt: '2026-08-01T00:00:00.000Z',
            lastSeenAt: '2026-08-02T00:00:00.000Z',
            latestEventId: 'evt-1',
            affectedAgentGroupIds: ['feed_intel'],
            activeAgentGroupIds: ['feed_intel'],
            affectedSessionIds: [],
            affectedTaskIds: [],
            stages: [],
            latestSuccessfulOutcome: null,
            nextStep: null,
            silencedUntil: null,
            silencedReason: null,
            occurrences: [],
          },
        ],
      },
    });
    renderPage();
    const heading = await screen.findByRole('heading', { name: '正在发生的问题' });
    expect(heading.nextElementSibling).toHaveTextContent('1');
    const section = document.querySelector('[data-overview-section="firing-issues"]') as HTMLElement;
    const tiles = document.querySelector('[data-overview-section="group-tiles"]') as HTMLElement;
    expect(section.compareDocumentPosition(tiles) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Feed Intel' })).toHaveAttribute(
      'data-entity-kind',
      'agent_group',
    );
    expect(section.querySelector('.font-mono')).toBeNull();
    expect(within(section).getByText('MCP 工具调用失败').closest('li')).toHaveAttribute('data-severity', 'error');
  });

  it('writes each activity record on one line with a dot, the clock time and where it happened', async () => {
    const event = {
      id: 'evt-warn',
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      occurredAt: new Date().toISOString(),
      agentGroupId: 'feed_intel',
      sessionId: null,
      taskId: null,
      causationId: null,
      summary: 'retry',
      detail: {},
    };
    installFetch({ incidentsEvents: { events: [event], hasMore: false, nextSince: null } });
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-event-id="evt-warn"]')).toBeTruthy());
    const row = document.querySelector('[data-event-id="evt-warn"]') as HTMLElement;
    expect(within(row).getByText('注意')).toBeInTheDocument();
    expect(row.querySelector('[data-status-dot="warning"]')).not.toBeNull();
    expect(within(row).getByText(/^\d{2}:\d{2}$/)).toBeInTheDocument();
    expect(row.querySelector('.font-mono')).toBeNull();
    expect(row.querySelectorAll('span.block')).toHaveLength(0);
  });
});

describe('OverviewPage resource row', () => {
  it('writes each resource as a muted label with its value in the stronger text colour', async () => {
    installFetch({
      groups: { groups: [] },
      now: {
        ...UNSAMPLED_NOW,
        resources: { hostRssMb: 412, cpuLoad1m: 0.84, dbSizeMb: 286, dataDirMb: 3277 },
      },
    });
    renderPage();
    const row = await waitFor(() => {
      const found = document.querySelector('[data-overview-section="resources"]') as HTMLElement;
      expect(within(found).getByText('412 MB')).toBeInTheDocument();
      return found;
    });
    expect(within(row).getByText('412 MB')).toHaveClass('text-text');
    expect(within(row).getByText('3.2 GB')).toHaveClass('text-text');
    expect(within(row).getByText('0.84')).toHaveClass('text-text');
    expect(row).toHaveTextContent('主进程内存 412 MB');
    expect(row).toHaveTextContent('中央库 286 MB');
  });
});

describe('OverviewPage system pulse', () => {
  it('falls back to 未采样 for every field when the state sampler has nothing and the events read fails', async () => {
    installFetch({ groups: { groups: [] }, now: UNSAMPLED_NOW, failEvents: true });
    renderPage();
    await waitFor(() => {
      const pulse = document.querySelector('[data-overview-section="pulse"]') as HTMLElement;
      expect(within(pulse).getAllByText('未采样')).toHaveLength(8);
    });
  });

  it('renders real numbers once the sampler has a value', async () => {
    installFetch({
      groups: { groups: [] },
      now: {
        ...UNSAMPLED_NOW,
        containers: { running: 3, list: [] },
        sessions: { active: 5, running: 3 },
        cost: { todayUsd: 1.23, todayTokens: 400 },
      },
    });
    renderPage();
    await waitFor(() => {
      const pulse = document.querySelector('[data-overview-section="pulse"]') as HTMLElement;
      expect(within(pulse).getByText('3')).toBeInTheDocument();
      expect(within(pulse).getByText('5')).toBeInTheDocument();
      expect(within(pulse).getByText('$1.23')).toBeInTheDocument();
    });
  });
});

describe('OverviewPage 24h error count', () => {
  function incident(id: number, severity: 'warn' | 'error') {
    return {
      id: `incident-${id}`,
      kind: 'delivery.failed',
      severity,
      occurredAt: new Date(Date.now() - id * 1000).toISOString(),
      agentGroupId: null,
      sessionId: null,
      taskId: null,
      causationId: null,
      summary: `incident ${id}`,
      detail: {},
    };
  }

  it('shows the server total, not the errors on a loaded page that warnings filled up', async () => {
    const page = Array.from({ length: 200 }, (_, i) => incident(i, i < 150 ? 'warn' : 'error'));
    installFetch({
      groups: { groups: [] },
      incidentsEvents: { events: page, hasMore: true, nextSince: page[199]!.occurredAt },
      errorCount: { events: [page[150]], hasMore: true, nextSince: page[150]!.occurredAt, total: 1234 },
    });
    renderPage();
    await waitFor(() => {
      const pulse = document.querySelector('[data-overview-section="pulse"]') as HTMLElement;
      expect(within(pulse).getByText('1,234')).toBeInTheDocument();
    });
    const pulse = document.querySelector('[data-overview-section="pulse"]') as HTMLElement;
    expect(within(pulse).queryByText('50')).toBeNull();
    const countRequest = vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([input]) => String(input))
      .find((url) => url.includes('count=1'));
    expect(countRequest).toContain('severities=error%2Ccritical');
    expect(countRequest).toContain('since=');
  });
});

describe('Overview 24-hour window', () => {
  afterEach(() => vi.useRealTimers());

  it('moves the window start forward while the page stays open', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    installFetch({ groups: { groups: [] } });
    renderPage();
    const sinceOfCountRequests = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map(([input]) => String(input))
        .filter((url) => url.includes('count=1'))
        .map((url) => new URL(url, 'http://panel.test').searchParams.get('since'));
    await waitFor(() => expect(sinceOfCountRequests()).toContain('2026-11-30T00:00:00.000Z'));

    vi.setSystemTime(new Date('2026-12-02T01:00:00Z'));
    vi.advanceTimersByTime(5 * 60_000);

    await waitFor(() => expect(sinceOfCountRequests().at(-1)).toBe('2026-12-01T01:00:00.000Z'));
  });
});

describe('Overview activity targets', () => {
  it('shows one name when the session is named after its agent', async () => {
    const snapshot = emptySnapshot([
      {
        id: 'sess-audit',
        agentGroupId: 'audit_agent',
        displayName: '审计官',
        status: 'active',
        containerStatus: 'stopped',
      },
    ]);
    (snapshot.entities as { agentGroups: unknown[] }).agentGroups = [{ id: 'audit_agent', name: '审计官' }];
    installFetch({
      groups: { groups: [] },
      snapshot,
      incidentsEvents: {
        events: [
          {
            id: 'evt-audit',
            kind: 'delivery.failed',
            severity: 'error',
            occurredAt: new Date().toISOString(),
            agentGroupId: 'audit_agent',
            sessionId: 'sess-audit',
            taskId: null,
            causationId: null,
            summary: 'delivery failed',
            detail: {},
          },
        ],
        hasMore: false,
        nextSince: null,
      },
    });
    renderPage();
    const row = await waitFor(() => {
      const found = document.querySelector('[data-event-id="evt-audit"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    await waitFor(() => expect(within(row).getAllByText('审计官')).toHaveLength(1));
  });
});

describe('Overview runtime domain four-language updates', () => {
  it('updates already displayed event copy and kind labels without replacing rows or refetching facts', async () => {
    const { default: i18next } = await import('i18next');
    const { I18nextProvider } = await import('react-i18next');
    const { act } = await import('@testing-library/react');
    const { runtimeResources } = await import('../../../src/shared/i18n/runtime-copy');
    const { translationResources } = await import('../../../src/shared/i18n/resources');
    const engine = i18next.createInstance();
    await engine.init({
      resources: { ...translationResources, 'zh-HK': runtimeResources['zh-HK'], ja: runtimeResources.ja },
      lng: 'zh-CN',
      fallbackLng: 'zh-CN',
    });
    const value = {
      id: 'evt-runtime',
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      occurredAt: new Date().toISOString(),
      agentGroupId: 'feed_intel',
      sessionId: null,
      taskId: null,
      causationId: null,
      summary: 'raw summary / 原文',
      detail: { attempts: 2 },
    };
    installFetch({ incidentsEvents: { events: [value], hasMore: false, nextSince: null } });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <OverviewPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('消息发送失败，已安排重试');
    const row = document.querySelector('[data-event-id="evt-runtime"]');
    const tile =
      document.querySelector('[data-group-tile="feed_intel"]') ??
      screen.getByText('Feed Intel').closest('[data-group-tile]');
    const requests = vi.mocked(globalThis.fetch).mock.calls.length;
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN']) {
      await act(() => engine.changeLanguage(locale));
      const tree = runtimeResources[locale as keyof typeof runtimeResources].translation;
      expect(within(row as HTMLElement).getByText(tree.runtimeCopy.retryHeadline)).toBeInTheDocument();
      expect(
        within(row as HTMLElement).queryByText(
          tree.runtimeKinds.joined
            .replace('{{scope}}', tree.runtimeKinds.scope.delivery)
            .replace('{{action}}', tree.runtimeKinds.action['retry-scheduled']),
        ),
      ).toBeNull();
      expect(document.querySelector('[data-event-id="evt-runtime"]')).toBe(row);
      expect(screen.getByText('Feed Intel').closest('[data-group-tile]')).toBe(tile);
      expect(tile).toHaveAttribute('data-group-health', 'idle');
      expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(requests);
    }
    expect(value.summary).toBe('raw summary / 原文');
  });
});

describe('Overview complete four-language read states', () => {
  async function fixture() {
    const { default: i18next } = await import('i18next');
    const { overviewUsageResources } = await import('../../../src/shared/i18n/overview-usage-copy');
    const { productErrorResources } = await import('../../../src/shared/i18n/product-error-copy');
    const engine = i18next.createInstance();
    await engine.init({
      resources: Object.fromEntries(
        Object.entries(overviewUsageResources).map(([locale, value]) => [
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
    });
    return { engine, overviewUsageResources, productErrorResources };
  }
  it('does not call an initial failed activity read empty and updates its product explanation in place', async () => {
    const { I18nextProvider } = await import('react-i18next');
    const { act } = await import('@testing-library/react');
    const { engine, overviewUsageResources, productErrorResources } = await fixture();
    installFetch({ failEvents: true });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <OverviewPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText(productErrorResources['zh-CN'].translation.productError.overviewActivityReadFailed);
    const requests = vi.mocked(fetch).mock.calls.length;
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(
        screen.getByText(productErrorResources[locale].translation.productError.overviewActivityReadFailed),
      ).toBeInTheDocument();
      expect(screen.queryByText(overviewUsageResources[locale].translation.overview.emptyActivity)).toBeNull();
      expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
    }
  });
  it('retains a loaded activity row and error count when the next activity read fails', async () => {
    const { act } = await import('@testing-library/react');
    const callbacks: Array<() => void> = [];
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
      callbacks.push(callback);
      return 1000 + callbacks.length;
    }) as typeof setInterval);
    const event = {
      id: 'retained-event',
      kind: 'delivery.failed',
      severity: 'error',
      occurredAt: new Date().toISOString(),
      agentGroupId: null,
      sessionId: null,
      taskId: null,
      causationId: null,
      summary: 'Original retained event',
      detail: {},
    };
    installFetch({ incidentsEvents: { events: [event], hasMore: false, nextSince: null } });
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-event-id="retained-event"]')).toBeTruthy());
    const row = document.querySelector('[data-event-id="retained-event"]');
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input, init) =>
      String(input).includes('/events')
        ? ({ ok: false, status: 500, json: async () => ({ error: 'private' }) } as Response)
        : original(input, init),
    );
    await act(async () => {
      callbacks.forEach((callback) => callback());
    });
    await screen.findByText('无法完整读取最近活动；已载入的记录仍保留，请稍后重试。');
    expect(document.querySelector('[data-event-id="retained-event"]')).toBe(row);
    const pulse = document.querySelector('[data-overview-section="pulse"]') as HTMLElement;
    expect(within(pulse).getByText('1')).toBeInTheDocument();
    expect(screen.queryByText('private')).toBeNull();
  });
});
