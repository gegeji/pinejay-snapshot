import { problemCopyResources } from '../../../src/shared/i18n/problem-copy';
import { translationResources } from '../../../src/shared/i18n/resources';
import { renderMessage } from '../../../src/shared/i18n/render';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act } from '@testing-library/react';
import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { message } from '../../../src/shared/i18n/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import ProblemsPage from './ProblemsPage';
import type { IssueGroupView } from '../types-events';

afterEach(() => vi.restoreAllMocks());

function issue(key: string, state: IssueGroupView['state'], lastSeenAt: string): IssueGroupView {
  return {
    issueKey: key,
    keyVersion: 1,
    title: `${key} 标题`,
    diagnosis: '诊断',
    impact: null,
    recommendation: null,
    peakSeverity: 'error',
    latestSeverity: 'error',
    state,
    stateReason: state === 'firing' ? 'unresolved_failure' : state === 'silenced' ? 'ack_active' : 'recovered_signal',
    occurrenceCount: 3,
    occurrenceCountsByAgentGroup: [{ agentGroupId: 'feed_intel', occurrenceCount: 3 }],
    firstSeenAt: '2026-09-01T00:00:00.000Z',
    lastSeenAt,
    latestEventId: `${key}-event`,
    affectedAgentGroupIds: ['feed_intel'],
    activeAgentGroupIds: state === 'firing' ? ['feed_intel'] : [],
    affectedSessionIds: [],
    affectedTaskIds: [],
    stages: [],
    latestSuccessfulOutcome: null,
    nextStep: null,
    owner: 'runtime',
    silencedUntil: null,
    silencedReason: null,
    evidence: {
      raw: 'code=137 signal=null',
      execution: '运行容器 · x1nejmwz',
      executionTooltip: 'inc-1788602431802-x1nejmwz',
      magnitude: 'durationMs=1200',
      causeChain: [],
    },
    occurrences: [],
  };
}

function response(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

describe('ProblemsPage', () => {
  it('projects every lifecycle section into the same six-column problem table with the correct agent scope', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-05T04:00:00.000Z'));

    const ongoing = {
      ...issue('ongoing', 'firing', '2026-09-05T04:00:00.000Z'),
      activeAgentGroupIds: ['ongoing-active'],
      affectedAgentGroupIds: ['ongoing-affected'],
    };
    const stopped = {
      ...issue('stopped', 'resolved', '2026-09-05T03:00:00.000Z'),
      activeAgentGroupIds: ['stopped-active'],
      affectedAgentGroupIds: ['stopped-affected'],
    };
    const expired = {
      ...issue('expired', 'expired', '2026-08-01T03:00:00.000Z'),
      activeAgentGroupIds: ['expired-active'],
      affectedAgentGroupIds: ['expired-affected'],
    };
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/runtime-board/snapshot?view=shell') {
        return Promise.resolve(
          response({
            entities: { agentGroups: [], sessions: [], tasks: [] },
          }),
        );
      }
      if (url.includes('states=expired'))
        return Promise.resolve(response({ issues: [expired], complete: true, scannedEventCount: 1 }));
      if (url.startsWith('/api/runtime-board/issues?'))
        return Promise.resolve(response({ issues: [ongoing, stopped], complete: true, scannedEventCount: 2 }));
      return Promise.resolve(response({}));
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/problems']}>
        <Routes>
          <Route path="/problems" element={<ProblemsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('ongoing 标题')).toBeInTheDocument();
    expect(screen.getByText('最近停止（24 小时内）')).toBeInTheDocument();
    expect(screen.getByText('历史档案')).toBeInTheDocument();
    expect(screen.getAllByText('状态')).toHaveLength(3);
    expect(screen.getAllByText('问题')).toHaveLength(4);
    expect(screen.getAllByText('影响智能体')).toHaveLength(3);
    expect(screen.getByText('曾影响')).toBeInTheDocument();
    expect(screen.getAllByText('次数')).toHaveLength(3);
    expect(screen.getAllByText('首次')).toHaveLength(3);
    const ongoingLink = screen.getByRole('link', { name: /ongoing 标题/ });
    expect(ongoingLink).toHaveAttribute('href', '/problems/ongoing');
    const ongoingRow = ongoingLink.closest<HTMLElement>('[role="row"]');
    expect(ongoingRow).not.toBeNull();
    expect(within(ongoingRow!).getByRole('link', { name: 'ongoing-active' })).toHaveAttribute(
      'href',
      '/groups/ongoing-active',
    );
    const stoppedRow = screen.getByRole('link', { name: /stopped 标题/ }).closest<HTMLElement>('[role="row"]');
    expect(stoppedRow).not.toBeNull();
    expect(within(stoppedRow!).getByRole('link', { name: 'stopped-active' })).toHaveAttribute(
      'href',
      '/groups/stopped-active',
    );
    const expiredRow = screen.getByRole('link', { name: /expired 标题/ }).closest<HTMLElement>('[role="row"]');
    expect(expiredRow).not.toBeNull();
    expect(within(expiredRow!).getByRole('link', { name: 'expired-affected' })).toHaveAttribute(
      'href',
      '/groups/expired-affected',
    );
    expect(within(ongoingRow!).queryByText('运行容器 · x1nejmwz')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /expired 标题/ })).toHaveAttribute('href', '/problems/expired');
  });

  it('keeps an older host projection readable when new evidence fields are absent', async () => {
    const current = issue('legacy-host', 'firing', '2026-09-05T04:00:00.000Z');
    const { evidence: _evidence, occurrenceCountsByAgentGroup: _counts, ...legacy } = current;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/runtime-board/snapshot?view=shell') {
        return Promise.resolve(
          response({
            entities: { agentGroups: [{ id: 'feed_intel', name: 'Feed intelligence' }], sessions: [], tasks: [] },
          }),
        );
      }
      if (url.includes('states=expired'))
        return Promise.resolve(response({ issues: [], complete: true, scannedEventCount: 0 }));
      if (url.startsWith('/api/runtime-board/issues?'))
        return Promise.resolve(response({ issues: [legacy], complete: true, scannedEventCount: 1 }));
      return Promise.resolve(response({}));
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/problems']}>
        <Routes>
          <Route path="/problems" element={<ProblemsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('legacy-host 标题')).toBeInTheDocument();
    expect(screen.queryByText('原文')).not.toBeInTheDocument();
  });
});

async function problemDomainEngine() {
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(problemCopyResources).map(([locale, bundle]) => [
        locale,
        {
          translation: {
            ...translationResources[locale === 'zh-CN' ? 'zh-CN' : 'en'].translation,
            ...bundle.translation,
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

it('changes real problem rows in one mount without new requests or changing raw selection links', async () => {
  const engine = await problemDomainEngine();
  const values = [0, 1, 2, 12003].map((seconds, i) => ({
    ...issue('raw-problem-' + i, 'firing', new Date().toISOString()),
    title: 'legacy title',
    titleMessage: message('problemCopy.findingCaseStalled.diagnosis.reviewBacklog', {
      count: seconds,
      hours: 2,
    }),
    occurrenceCount: seconds,
  }));
  const requests: string[] = [];
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/snapshot?view=shell'))
      return Promise.resolve(
        response({
          schemaVersion: 2,
          entities: { agentGroups: [{ id: 'feed_intel', name: 'Raw 智能體 <demo>' }], sessions: [], tasks: [] },
        }),
      );
    if (url.includes('states=expired'))
      return Promise.resolve(response({ issues: [], complete: true, scannedEventCount: 0 }));
    return Promise.resolve(response({ issues: values, complete: true, scannedEventCount: 4 }));
  }) as typeof fetch;
  const view = render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/problems?filter.agentGroup=feed_intel']}>
        <Routes>
          <Route path="/problems" element={<ProblemsPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await screen.findByRole('link', { name: renderMessage(engine, values[0].titleMessage) });
  const count = requests.length;
  const firstRow = view.container.querySelector('[data-issue-id="raw-problem-0"]');
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
    await act(() => engine.changeLanguage(locale));
    for (const value of values) {
      const link = screen.getByRole('link', { name: renderMessage(engine, value.titleMessage) });
      expect(link).toHaveAttribute('href', '/problems/' + value.issueKey + '?filter.agentGroup=feed_intel');
      expect(link.closest('[role="row"]')).toHaveAttribute('data-occurrence-count', String(value.occurrenceCount));
    }
    expect(view.container.querySelector('[data-issue-id="raw-problem-0"]')).toBe(firstRow);
    expect(screen.getAllByText('Raw 智能體 <demo>').length).toBeGreaterThan(0);
    expect(requests).toHaveLength(count);
  }
});

describe('ProblemsPage board layout', () => {
  function mountWith(options: { complete?: boolean; archived?: IssueGroupView[]; current?: IssueGroupView[] }) {
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/runtime-board/snapshot?view=shell')
        return Promise.resolve(
          response({
            schemaVersion: 2,
            entities: {
              agentGroups: [
                { id: 'feed_intel', name: 'Feed Intel' },
                { id: 'other_group', name: 'Other Group' },
              ],
              sessions: [],
              tasks: [],
            },
          }),
        );
      if (url.includes('states=expired'))
        return Promise.resolve(response({ issues: options.archived ?? [], complete: true, scannedEventCount: 0 }));
      return Promise.resolve(
        response({
          issues: options.current ?? [],
          complete: options.complete ?? true,
          scannedEventCount: 2000,
        }),
      );
    }) as typeof fetch;
    return render(
      <MemoryRouter initialEntries={['/problems']}>
        <Routes>
          <Route path="/problems" element={<ProblemsPage />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('says the event window is partial in a rounded notice rather than a square bordered block', async () => {
    mountWith({ complete: false, current: [issue('ongoing', 'firing', new Date().toISOString())] });
    const notice = await screen.findByText('仅统计最近 2,000 条事件，更早未计入。');
    const block = notice.closest('[data-notice]');
    expect(block).toHaveAttribute('data-notice', 'info');
    expect(block).toHaveClass('rounded-md');
    expect(block).not.toHaveClass('border');
  });

  it('shows the section and its count in the heading, a severity for live problems and a dot for the rest', async () => {
    const now = new Date().toISOString();
    mountWith({
      current: [issue('ongoing', 'firing', now), issue('quiet', 'resolved', now)],
      archived: [issue('old', 'expired', '2026-01-01T00:00:00.000Z')],
    });
    await screen.findByText('ongoing 标题');
    const live = document.querySelector('[data-problems-section="active"]') as HTMLElement;
    expect(within(live).getByRole('heading', { name: '正在发生' })).toBeInTheDocument();
    expect(within(live).getByRole('heading').nextElementSibling).toHaveTextContent('1');
    expect(live.querySelector('[data-severity="error"]')).not.toBeNull();
    const stopped = document.querySelector('[data-problems-section="settled"]') as HTMLElement;
    const stoppedDot = stopped.querySelector('[data-status-dot]');
    expect(stoppedDot).toHaveAttribute('data-status-dot', 'idle');
    expect(stoppedDot).toHaveTextContent('已停止');
    expect(document.querySelector('[data-status-tone]')).toBeNull();
  });

  it('keeps agent names and counts in the body face; monospace stays out of the rows', async () => {
    mountWith({
      current: [{ ...issue('ongoing', 'firing', new Date().toISOString()), activeAgentGroupIds: ['feed_intel'] }],
    });
    const row = (await screen.findByText('ongoing 标题')).closest('[role="row"]') as HTMLElement;
    expect(row.querySelector('.font-mono')).toBeNull();
    expect(within(row).getByRole('link', { name: 'Feed Intel' })).toBeInTheDocument();
  });

  it('opens only the first five archive rows and offers the rest', async () => {
    const old = (i: number) => issue(`old-${i}`, 'expired', `2026-01-0${i}T00:00:00.000Z`);
    mountWith({ archived: [1, 2, 3, 4, 5, 6, 7].map(old) });
    await screen.findByText('old-7 标题');
    const archive = document.querySelector('[data-problems-section="history"]') as HTMLElement;
    expect(within(archive).getAllByRole('link', { name: /标题/ })).toHaveLength(5);
    expect(within(archive).getByRole('heading').nextElementSibling).toHaveTextContent('7');
    await userEvent.click(within(archive).getByRole('button', { name: '显示其余 2 条' }));
    expect(within(archive).getAllByRole('link', { name: /标题/ })).toHaveLength(7);
    expect(within(archive).queryByRole('button', { name: /显示其余/ })).toBeNull();
  });

  it('filters by the affected agent through the header select', async () => {
    mountWith({ current: [issue('ongoing', 'firing', new Date().toISOString())] });
    await screen.findByText('ongoing 标题');
    const select = screen.getByRole('combobox', { name: '影响智能体' });
    expect([...(select as HTMLSelectElement).options].map((option) => option.textContent)).toEqual([
      '全部',
      'Feed Intel',
      'Other Group',
    ]);
    await userEvent.selectOptions(select, 'other_group');
    await waitFor(() =>
      expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes('other_group'))).toBe(true),
    );
  });
});
