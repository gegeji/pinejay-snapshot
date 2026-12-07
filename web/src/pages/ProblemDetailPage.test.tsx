import { commonControlsResources } from '../../../src/shared/i18n/resources';
import { problemOperationsResources } from '../../../src/shared/i18n/problem-operations';
import { problemCopyResources } from '../../../src/shared/i18n/problem-copy';
import { translationResources } from '../../../src/shared/i18n/resources';
import { renderMessage } from '../../../src/shared/i18n/render';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import ProblemDetailPage, { ProblemActionError } from './ProblemDetailPage';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { apiErrorFromBody } from '../lib/apiError';
import type { IssueGroupView } from '../types-events';
import { webI18n } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';

afterEach(async () => {
  await act(async () => {
    await webI18n.changeLanguage('zh-CN');
  });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ISSUE: IssueGroupView = {
  issueKey: 'issue-v1-container',
  keyVersion: 1,
  title: '容器异常退出',
  diagnosis: '容器在没有被主机主动终止的情况下结束。',
  impact: '当前回合可能中断。',
  recommendation: null,
  peakSeverity: 'error',
  latestSeverity: 'error',
  state: 'firing',
  stateReason: 'unresolved_failure',
  occurrenceCount: 11,
  occurrenceCountsByAgentGroup: [
    { agentGroupId: 'feed_intel', occurrenceCount: 1 },
    { agentGroupId: 'other_group', occurrenceCount: 10 },
  ],
  firstSeenAt: '2026-09-01T12:15:00.000Z',
  lastSeenAt: '2026-09-04T09:30:00.000Z',
  latestEventId: 'evt-container',
  affectedAgentGroupIds: ['feed_intel', 'other_group'],
  activeAgentGroupIds: ['feed_intel'],
  affectedSessionIds: ['sess-feed'],
  affectedTaskIds: [],
  stages: [],
  latestSuccessfulOutcome: null,
  nextStep: '检查容器最后输出。',
  owner: 'container-runtime',
  silencedUntil: null,
  silencedReason: null,
  evidence: {
    raw: 'errorMessage=Error: getaddrinfo ENOTFOUND api.telegram.org [code=ENOTFOUND]',
    execution: null,
    magnitude: 'durationMs=142380',
    causeChain: [
      'TypeError: fetch failed',
      'caused by AggregateError: all addresses failed',
      '+ Error: getaddrinfo ENOTFOUND api.telegram.org [code=ENOTFOUND]',
    ],
  },
  occurrences: [
    {
      id: 'evt-container',
      kind: 'container.exited',
      severity: 'error',
      occurredAt: '2026-09-04T09:30:00.000Z',
      agentGroupId: 'feed_intel',
      sessionId: 'sess-feed',
      taskId: null,
      causationId: null,
      summary: 'container exited',
      detail: { code: 137, signal: null, durationMs: 142380 },
    },
  ],
};

function response(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function renderPage(issue: IssueGroupView = ISSUE, inspection?: unknown, logLines?: string[]) {
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/runtime-board/snapshot?view=shell') {
      return Promise.resolve(
        response({
          entities: {
            agentGroups: [
              { id: 'feed_intel', name: 'Feed intelligence' },
              { id: 'other_group', name: 'Other agent' },
            ],
            sessions: [],
            tasks: [],
          },
        }),
      );
    }
    if (inspection && url.endsWith('/inspection')) return Promise.resolve(response(inspection));
    if (url.includes('/logs'))
      return Promise.resolve(response({ session: null, lines: logLines ?? [], readErrors: [] }));
    if (url === `/api/runtime-board/issues/${issue.issueKey}`) return Promise.resolve(response(issue));
    return Promise.resolve(response({}));
  }) as typeof fetch;
  return render(
    <MemoryRouter initialEntries={[`/problems/${issue.issueKey}?filter.agentGroup=feed_intel`]}>
      <Routes>
        <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProblemDetailPage', () => {
  describe('service log block', () => {
    const lines = [
      '[20:51:40.112] INFO container wake session=a81c07d2 reason=task',
      '\u001b[33m[20:52:05.331] WARN\u001b[39m memory high session=a81c07d2 rss=1.9GB',
      '[20:52:07.020] ERROR container exited code=137 signal=SIGKILL',
    ];

    it('shows the lines near the latest occurrence in time, level and message lanes', async () => {
      renderPage(ISSUE, undefined, lines);
      const block = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-problem-host-logs]');
        expect(found).not.toBeNull();
        return found!;
      });
      expect(block).toHaveTextContent('服务日志');
      expect(block).toHaveTextContent('这次记录前后 30 秒内提到会话 sess-fee 的行，共 3 行');
      const rows = [...block.querySelectorAll('li')];
      expect(rows.map((row) => row.dataset.logLevel)).toEqual(['INFO', 'WARN', 'ERROR']);
      expect(rows[1]).toHaveTextContent('20:52:05.331');
      expect(rows[1]).toHaveTextContent('memory high session=a81c07d2 rss=1.9GB');
      expect(block.textContent).not.toContain('[33m');
      expect(rows[1].children[1]).toHaveClass('text-warning');
      expect(rows[2].children[1]).toHaveClass('text-danger-text');
      expect(rows[2].children[2]).toHaveClass('text-danger-text');
      const url = vi
        .mocked(globalThis.fetch)
        .mock.calls.map((call) => String(call[0]))
        .find((value) => value.includes('/logs'))!;
      expect(url).toContain('/api/runtime-board/sessions/sess-feed/logs?');
      expect(url).toContain(`around=${encodeURIComponent('2026-09-04T09:30:00.000Z')}`);
      expect(url).toContain('windowMs=30000');
    });

    it('draws nothing when no line matches, and asks for nothing without a session', async () => {
      renderPage(ISSUE, undefined, []);
      await screen.findByRole('heading', { name: '最近一次记录' });
      await waitFor(() =>
        expect(vi.mocked(globalThis.fetch).mock.calls.some((call) => String(call[0]).includes('/logs'))).toBe(true),
      );
      expect(document.querySelector('[data-problem-host-logs]')).toBeNull();
      cleanup();
      renderPage({ ...ISSUE, occurrences: [{ ...ISSUE.occurrences[0], sessionId: null }] }, undefined, lines);
      await screen.findByRole('heading', { name: '最近一次记录' });
      expect(vi.mocked(globalThis.fetch).mock.calls.some((call) => String(call[0]).includes('/logs'))).toBe(false);
      expect(document.querySelector('[data-problem-host-logs]')).toBeNull();
    });
  });

  it('retains waiting thresholds and translates headers without inventing a zero-second label', async () => {
    vi.stubEnv('TZ', 'Asia/Shanghai');
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-05T10:00:01Z'));
    renderPage({
      ...ISSUE,
      occurrences: [
        {
          ...ISSUE.occurrences[0],
          kind: 'session.chat-blocked-by-task',
          detail: { waitingMessages: [{ id: 'raw-message', timestamp: '2026-09-05 10:00:00', channelType: 'wechat' }] },
        },
      ],
    });
    expect(await screen.findByRole('heading', { name: '等待中的消息' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /^已等$/ })).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: '已等 0 秒' })).toBeNull();
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByRole('heading', { name: 'Waiting messages' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: /^WeChat$/ })).toBeTruthy();
    expect(screen.getByRole('cell', { name: /^1 second$/ })).toBeTruthy();
  });
  it('keeps root-cause evidence and agent-local counts distinct from the global count', async () => {
    renderPage();
    expect(await screen.findByText('容器异常退出')).toBeInTheDocument();
    expect(screen.getAllByText('11 次，跨 2 个智能体').length).toBeGreaterThan(0);
    expect(screen.getAllByText('1 次')).not.toHaveLength(0);
    expect(screen.getByText('报错原文')).toBeInTheDocument();
    expect(screen.getByText('TypeError: fetch failed')).toBeInTheDocument();
    expect(screen.getByText('+ Error: getaddrinfo ENOTFOUND api.telegram.org [code=ENOTFOUND]')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '停止容器' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重建智能体容器' })).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toBeInTheDocument();
  });

  it('heads the page with the list name as a back link, the state line under the title, and the actions on the right', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { level: 1, name: '容器异常退出' })).toBeInTheDocument();
    const back = document.querySelector('[data-back-link]') as HTMLElement;
    expect(back).toHaveAttribute('href', '/problems?filter.agentGroup=feed_intel');
    expect(back).toHaveTextContent(/^问题$/);
    const line = document.querySelector('[data-problem-status]') as HTMLElement;
    expect(within(line).getByText('错误，正在发生')).toBeInTheDocument();
    expect(within(line).getByText('11 次，跨 2 个智能体')).toBeInTheDocument();
    expect(document.querySelector('[data-status-tone]')).toBeNull();
    expect(screen.getByRole('combobox', { name: '静默' })).toBeInTheDocument();
  });

  it('writes the state records with the shared timeline and folds the technical record until opened', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('heading', { level: 1, name: '容器异常退出' });
    const log = document.querySelector('[data-problem-state-log] [data-timeline]') as HTMLElement;
    expect(within(log).getAllByRole('listitem')).toHaveLength(2);
    expect(within(log).getByText('首次记录')).toBeInTheDocument();
    const technical = document.querySelector('[data-problem-technical]') as HTMLElement;
    expect(within(technical).queryByText('事件编号')).toBeNull();
    await user.click(within(technical).getByRole('button', { name: '技术细节' }));
    expect(within(technical).getByText('所属模块')).toBeInTheDocument();
    expect(within(technical).getByText('container-runtime')).toBeInTheDocument();
    expect(within(technical).getByText('container.exited')).toBeInTheDocument();
    expect(within(technical).getByText('evt-container')).toBeInTheDocument();
    expect(within(technical).getByText('原因链')).toBeInTheDocument();
    expect(within(technical).getByText('TypeError: fetch failed')).toBeInTheDocument();
  });

  it('folds the inspection basis into the technical details instead of a section of its own', async () => {
    const user = userEvent.setup();
    renderPage(ISSUE, {
      latest: {
        issueKey: ISSUE.issueKey,
        inspectedAt: '2026-09-04T10:00:00Z',
        basis: { latestEventId: 'evt-container', occurrenceCount: 11, revision: 'abcdef1234567', format: 3 },
        session: 's',
        location: { summary: '容器运行时', components: ['runner'] },
        cause: { status: 'partial', text: '内存超过上限。', missing: '尚未查明增长从哪一版开始。' },
        impact: '当前批次未保存。',
        pattern: '每次批量写入后出现',
        relatedWork: ['DEV-demo'],
        action: { needed: true, text: '拆分批量写入。' },
        evidence: ['evt-container', 'src/runner.ts:10'],
        fieldEvidence: {},
        details: '完整技术记录',
        path: { scale: 'module', nodes: [], links: [] },
      },
      run: null,
      newOccurrences: 0,
    });
    await screen.findByText('内存超过上限。');
    expect(document.querySelector('details')).toBeNull();
    expect(screen.getByText('abcdef1')).toBeInTheDocument();
    const technical = document.querySelector('[data-problem-technical]') as HTMLElement;
    expect(within(technical).queryByText('容器运行时')).toBeNull();
    await user.click(within(technical).getByRole('button', { name: '技术细节' }));
    for (const label of ['位置', '原因', '影响', '重复规律', '相关工作', '依据'])
      expect(within(technical).getByText(label)).toBeInTheDocument();
    expect(within(technical).getByText('容器运行时')).toBeInTheDocument();
    expect(within(technical).getByRole('link', { name: 'DEV-demo' })).toHaveAttribute('href', '/development/DEV-demo');
    expect(within(technical).getByText(/src\/runner\.ts:10/)).toBeInTheDocument();
    expect(document.querySelector('[data-inspection-scale]')).toBeNull();
  });

  it('writes the latest record time in the short form with seconds, like the other short times', async () => {
    renderPage();
    const record = await screen.findByText('最近一次记录');
    const card = record.closest('section') as HTMLElement;
    expect(within(card).getByText(/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)).toBeInTheDocument();
  });

  it('copies the event, task and session ids from the technical details', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    renderPage({ ...ISSUE, occurrences: [{ ...ISSUE.occurrences[0], taskId: 'task-1' }] });
    await screen.findByRole('heading', { level: 1, name: '容器异常退出' });
    // userEvent installs its own clipboard stub; replace it after setup.
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const technical = document.querySelector('[data-problem-technical]') as HTMLElement;
    await user.click(within(technical).getByRole('button', { name: '技术细节' }));
    const buttons = within(technical).getAllByRole('button', { name: '复制' });
    expect(buttons).toHaveLength(3);
    await user.click(buttons[0]!);
    expect(writeText).toHaveBeenCalledWith('evt-container');
    expect(await within(technical).findByRole('button', { name: '已复制' })).toBeInTheDocument();
    await user.click(within(technical).getAllByRole('button', { name: '复制' })[0]!);
    expect(writeText).toHaveBeenLastCalledWith('task-1');
  });

  it('joins lists with the language list separator, not a hard-coded comma', async () => {
    renderPage({ ...ISSUE, activeAgentGroupIds: ['feed_intel', 'other_group'] });
    const label = await screen.findByText('当前受影响智能体');
    await waitFor(() => expect(label.nextElementSibling).toHaveTextContent('feed_intel，other_group'));
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByText('Currently affected').nextElementSibling).toHaveTextContent('feed_intel, other_group');
  });

  it('folds the per-agent counts to one line on a narrow screen and opens them on request', async () => {
    const user = userEvent.setup();
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    try {
      renderPage();
      const section = (await waitFor(() => {
        const found = document.querySelector('[data-problem-group-counts]');
        expect(found).not.toBeNull();
        return found;
      })) as HTMLElement;
      expect(within(section).queryByRole('list')).toBeNull();
      await user.click(within(section).getByRole('button', { name: /全部影响智能体及次数/ }));
      expect(within(section).getByRole('list')).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  });

  it('shows only the five newest history rows until the rest are asked for', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 8 }, (_, i) => ({
      ...ISSUE.occurrences[0],
      id: `evt-${i}`,
      summary: `记录 ${i}`,
      sessionId: `sess-${i}`,
      occurredAt: `2026-09-0${i + 1}T09:30:00.000Z`,
    }));
    renderPage({ ...ISSUE, occurrences: many });
    await screen.findByRole('heading', { level: 1, name: '容器异常退出' });
    const history = document.querySelector('[data-problem-history]') as HTMLElement;
    expect(within(history).getAllByRole('row')).toHaveLength(1 + 5);
    await user.click(within(history).getByRole('button', { name: '显示其余 3 条' }));
    expect(within(history).getAllByRole('row')).toHaveLength(1 + 8);
  });

  it('omits repeated sessions and collapses only history rows with no distinguishing field', async () => {
    const retry = (id: string, occurredAt: string, attempts: number) => ({
      id,
      kind: 'delivery.retry-scheduled' as const,
      severity: 'warn' as const,
      occurredAt,
      agentGroupId: 'feed_intel',
      sessionId: 'sess-delivery',
      taskId: null,
      causationId: null,
      summary: 'Delivery retry scheduled (Error)',
      detail: {
        attempts,
        nextAttemptAt: '2026-09-06T08:11:26.840Z',
        messageId: 'msg-delivery-1234',
        channelType: 'wechat',
      },
    });
    const repeated = (id: string, occurredAt: string) => ({
      id,
      kind: 'agent.mcp-tool-error' as const,
      severity: 'warn' as const,
      occurredAt,
      agentGroupId: 'feed_intel',
      sessionId: 'sess-repeated',
      taskId: null,
      causationId: null,
      summary: '同一条未分类失败',
      detail: {},
    });
    const retryIssue: IssueGroupView = {
      ...ISSUE,
      issueKey: 'issue-v1-delivery',
      title: '消息投递失败，正在重试',
      occurrenceCountsByAgentGroup: [{ agentGroupId: 'feed_intel', occurrenceCount: 11 }],
      occurrences: [
        retry('retry-4', '2026-09-05T09:14:44.833Z', 4),
        retry('retry-3', '2026-09-05T08:14:44.833Z', 3),
        repeated('same-2', '2026-09-02T08:14:44.833Z'),
        repeated('same-1', '2026-09-02T07:14:44.833Z'),
      ],
    };
    renderPage(retryIssue);
    expect((await screen.findAllByText('11 次')).length).toBeGreaterThan(0);
    expect(screen.queryByText('11 次，跨 1 个智能体')).not.toBeInTheDocument();
    expect(await screen.findByText(/^第 4 次重试；下次 /)).toBeInTheDocument();
    expect(screen.getByText(/^第 3 次重试；下次 /)).toBeInTheDocument();
    expect(screen.getByText('微信 1234')).toBeInTheDocument();
    expect(screen.getAllByLabelText('同上投递')).toHaveLength(1);
    expect(screen.getByText('共 2 次，09-02–09-02').closest('[data-history-count]')).toHaveAttribute(
      'data-history-count',
      '2',
    );
    expect(screen.getAllByLabelText('同上会话')).toHaveLength(1);
  });

  it.each([false, true])(
    'keeps the server confirmation when metadata is absent or unknown (%s)',
    async (unknownKey) => {
      const user = userEvent.setup();
      const requests: Array<{ url: string; body?: string }> = [];
      globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
        if (url === '/api/runtime-board/snapshot?view=shell') {
          return Promise.resolve(response({ entities: { agentGroups: [], sessions: [], tasks: [] } }));
        }
        if (url === '/api/runtime-board/issues/issue-v1-container') return Promise.resolve(response(ISSUE));
        if (url.endsWith('/stop-container')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { confirm?: boolean };
          return Promise.resolve(
            response(
              body.confirm
                ? { ok: true }
                : {
                    requiresConfirm: true,
                    summary: '停止当前容器会中断正在执行的回合。',
                    ...(unknownKey ? { summaryMessage: { key: 'future.confirmation', params: {} } } : {}),
                  },
            ),
          );
        }
        return Promise.resolve(response({}));
      }) as typeof fetch;
      render(
        <MemoryRouter initialEntries={['/problems/issue-v1-container']}>
          <Routes>
            <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );

      await user.click(await screen.findByRole('button', { name: '停止容器' }));
      expect(await screen.findByText('停止当前容器会中断正在执行的回合。')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '确认停止容器' }));
      await waitFor(() => expect(screen.getByText('停止容器已完成，操作回执已记录。')).toBeInTheDocument());
      const writes = requests
        .filter((request) => request.url.endsWith('/stop-container'))
        .map((request) => JSON.parse(request.body ?? '{}'));
      expect(writes).toHaveLength(2);
      expect(writes[0].opId).toBe(writes[1].opId);
      expect(writes[1].confirm).toBe(true);
    },
  );

  it('rerenders pending and completed operation messages without changing the operation identity', async () => {
    const user = userEvent.setup();
    const writes: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/runtime-board/snapshot?view=shell')
        return Promise.resolve(response({ entities: { agentGroups: [], sessions: [], tasks: [] } }));
      if (url === '/api/runtime-board/issues/issue-v1-container') return Promise.resolve(response(ISSUE));
      if (url.endsWith('/stop-container')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        writes.push(body);
        return Promise.resolve(
          response(
            body.confirm
              ? {
                  ok: true,
                  stopped: false,
                  summary: 'Original result',
                  summaryMessage: message('operation.result.stopContainerIdle', { session: 'sess-feed' }),
                }
              : {
                  requiresConfirm: true,
                  summary: 'Original confirmation',
                  summaryMessage: message('operation.confirm.stopContainer', { session: 'sess-feed' }),
                },
          ),
        );
      }
      return Promise.resolve(response({}));
    }) as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/problems/issue-v1-container']}>
        <Routes>
          <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: '停止容器' }));
    await act(async () => {
      await webI18n.changeLanguage('en');
    });
    expect(
      await screen.findByText('Stop the live container for session sess-feed. This interrupts any in-flight turn.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Cancel$/ })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Confirm Stop container' }));
    expect(await screen.findByText('Session sess-feed had no live container to stop.')).toBeInTheDocument();
    await act(async () => {
      await webI18n.changeLanguage('zh-CN');
    });
    expect(await screen.findByText('会话 sess-feed 没有需要停止的运行中容器。')).toBeInTheDocument();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ ...writes[0], confirm: true });
  });

  it('uses the server acknowledgement result and keeps it localizable', async () => {
    const user = userEvent.setup();
    const until = '2026-09-22T00:00:00.000Z';
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/runtime-board/snapshot?view=shell')
        return Promise.resolve(response({ entities: { agentGroups: [], sessions: [], tasks: [] } }));
      if (url === '/api/runtime-board/issues/issue-v1-container') return Promise.resolve(response(ISSUE));
      if (url.endsWith('/ack'))
        return Promise.resolve(
          response({
            ok: true,
            until,
            summary: 'Original ack',
            summaryMessage: message('operation.result.issueAckSet', { issue: ISSUE.issueKey, until }),
          }),
        );
      return Promise.resolve(response({}));
    }) as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/problems/issue-v1-container']}>
        <Routes>
          <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await user.selectOptions(await screen.findByRole('combobox', { name: '静默' }), '3');
    expect(await screen.findByText(`已设置问题 ${ISSUE.issueKey} 的静默，截止 ${until}。`)).toBeInTheDocument();
    await act(async () => {
      await webI18n.changeLanguage('en');
    });
    expect(await screen.findByText(`Set silence for problem ${ISSUE.issueKey} until ${until}.`)).toBeInTheDocument();
  });
});

it('rerenders a cancellation timeout after confirmation without another write', async () => {
  const user = userEvent.setup();
  const writes: Array<Record<string, unknown>> = [];
  const issue: IssueGroupView = {
    ...ISSUE,
    occurrences: [
      {
        ...ISSUE.occurrences[0],
        kind: 'session.chat-blocked-by-task',
        detail: { blockingTaskId: 'task-test', blockingTaskActive: true },
      },
    ],
  };
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/snapshot?view=shell'))
      return Promise.resolve(response({ entities: { agentGroups: [], sessions: [], tasks: [] } }));
    if (url.endsWith('/issues/issue-v1-container')) return Promise.resolve(response(issue));
    if (url.endsWith('/cancel-current')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      writes.push(body);
      if (!body.confirm)
        return Promise.resolve(
          response({
            requiresConfirm: true,
            summary: 'Cancel task-test',
            summaryMessage: message('operation.confirm.cancelCurrentTask', {}),
          }),
        );
      return Promise.resolve({
        ok: false,
        status: 500,
        json: async () => ({
          ok: false,
          error: '等待后台任务取消确认超时；尚未确认取消完成。',
          errorCode: 'task_cancel_confirm_timeout',
          errorMessage: { key: 'productError.taskCancelConfirmTimeout', params: {} },
        }),
      } as Response);
    }
    return Promise.resolve(response({}));
  }) as typeof fetch;
  render(
    <MemoryRouter initialEntries={['/problems/issue-v1-container']}>
      <Routes>
        <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: '取消这次后台运行' }));
  await act(() => webI18n.changeLanguage('en'));
  await user.click(screen.getByRole('button', { name: /Confirm Cancel this background run/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Timed out waiting for the background task to confirm cancellation; cancellation has not been confirmed.',
  );
  await act(() => webI18n.changeLanguage('zh-CN'));
  expect(screen.getByRole('alert')).toHaveTextContent('等待后台任务取消确认超时；尚未确认取消完成。');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual({ ...writes[0], confirm: true });
  expect(screen.queryByText('取消这次后台运行已完成，操作回执已记录。')).not.toBeInTheDocument();
  expect(screen.queryByText('这次后台运行已取消；系列保留，已完成写入未回滚。')).not.toBeInTheDocument();
});

it('renders the same stored HTTP failure in all four domain locales without another request', async () => {
  const engine = i18next.createInstance();
  await engine.init({
    resources: productErrorResources,
    lng: 'zh-CN',
    fallbackLng: false,
    supportedLngs: ['zh-CN', 'en', 'zh-HK', 'ja'],
    interpolation: { escapeValue: false },
  });
  const fetch = vi.spyOn(globalThis, 'fetch');
  const failure = apiErrorFromBody(
    { status: 500 },
    {
      errorCode: 'task_cancel_confirm_timeout',
      errorMessage: { key: 'productError.taskCancelConfirmTimeout', params: {} },
    },
  ).failure;
  render(
    <I18nextProvider i18n={engine}>
      <ProblemActionError failure={failure} />
    </I18nextProvider>,
  );
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByRole('alert')).toHaveTextContent(
      productErrorResources[locale].translation.productError.taskCancelConfirmTimeout,
    );
  }
  expect(fetch).not.toHaveBeenCalled();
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
            ...commonControlsResources[locale as keyof typeof commonControlsResources].translation,
            ...problemOperationsResources[locale as keyof typeof problemOperationsResources].translation,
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

it('retains the selected problem, pending confirmation, busy operation and failure across four language changes', async () => {
  const user = userEvent.setup();
  const engine = await problemDomainEngine();
  const selected: IssueGroupView = {
    ...ISSUE,
    titleMessage: message('problemCopy.containerExited.title.unexpected', { code: '137' }),
    nextStepMessage: message('problemCopy.recovery.containerExited', {}),
  };
  const writes: Array<Record<string, unknown>> = [];
  const requests: string[] = [];
  let finish!: (value: Response) => void;
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/snapshot?view=shell'))
      return Promise.resolve(response({ entities: { agentGroups: [], sessions: [], tasks: [] } }));
    if (url.endsWith('/issues/' + selected.issueKey)) return Promise.resolve(response(selected));
    if (url.endsWith('/stop-container')) {
      const body = JSON.parse(String(init?.body));
      writes.push(body);
      if (body.confirm)
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return Promise.resolve(
        response({
          requiresConfirm: true,
          summary: 'server confirmation',
          summaryMessage: message('operation.confirm.stopContainer', { session: 'sess-feed' }),
        }),
      );
    }
    return Promise.resolve(response({}));
  }) as typeof fetch;
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/problems/' + selected.issueKey + '?filter.agentGroup=feed_intel']}>
        <Routes>
          <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await user.click(await screen.findByRole('button', { name: '停止容器' }));
  const requestsAfterOpen = requests.length;
  const selectedHeading = screen.getByRole('heading', { level: 1, hidden: true });
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(selectedHeading).toHaveTextContent(renderMessage(engine, selected.titleMessage!));
    expect(
      screen.getByText(problemCopyResources[locale].translation.problemCopy.recovery.containerExited),
    ).toBeVisible();
    expect(screen.getByRole('dialog')).toHaveTextContent(
      renderMessage(engine, message('operation.confirm.stopContainer', { session: 'sess-feed' })),
    );
    expect(requests).toHaveLength(requestsAfterOpen);
    expect(writes).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: commonControlsResources[locale].translation.common.cancel }),
    ).toBeEnabled();
    expect(screen.getByRole('dialog')).not.toHaveTextContent('common.cancel');
  }
  await user.click(
    screen.getByRole('button', {
      name: renderMessage(
        engine,
        message('action.confirm', { action: renderMessage(engine, message('action.stopContainer', {})) }),
      ),
    }),
  );
  await waitFor(() => expect(writes).toHaveLength(2));
  const requestsWhileBusy = requests.length;
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(
      screen.getByRole('button', {
        name: renderMessage(
          engine,
          message('action.confirm', { action: renderMessage(engine, message('action.stopContainer', {})) }),
        ),
      }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(requests).toHaveLength(requestsWhileBusy);
  }
  await act(async () =>
    finish({
      ok: false,
      status: 500,
      json: async () => ({
        errorCode: 'internal_error',
        errorMessage: message('productError.internal', {}),
      }),
    } as Response),
  );
  await screen.findByRole('alert');
  const requestsAfterFailure = requests.length;
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByRole('alert')).toHaveTextContent(
      productErrorResources[locale].translation.productError.internal,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toBe(selectedHeading);
    expect(selectedHeading).toHaveTextContent('137');
    expect(screen.getByText('TypeError: fetch failed')).toBeInTheDocument();
    expect(requests).toHaveLength(requestsAfterFailure);
  }
  expect(writes[1]).toEqual({ ...writes[0], confirm: true });
  expect(writes[0].opId).toBeTruthy();
});
