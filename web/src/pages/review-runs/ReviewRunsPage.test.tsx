import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { webI18n } from '../../i18n';
import ReviewRunsPage from './ReviewRunsPage';
import type { ReviewRunSummary, ReviewRunsResponse } from './types';

function run(overrides: Partial<ReviewRunSummary>): ReviewRunSummary {
  return {
    runId: '20261025-015931',
    startedAt: '2026-10-25T01:59:31.000Z',
    status: 'pushed',
    legacy: false,
    sessionThreads: 95,
    threadsRead: 14,
    reads: 23,
    candidates: 4,
    submitted: 3,
    pushed: 2,
    answered: 1,
    rejected: 1,
    conclusion: '工作流事项反复被自动审批拦下',
    incompleteReason: null,
    ...overrides,
  };
}

const RESPONSE: ReviewRunsResponse = {
  days: 30,
  summary: { runs: 4, pushed: 2, answered: 1, incomplete: 2 },
  runs: [
    run({}),
    run({
      runId: '20261024-015931',
      startedAt: '2026-10-24T01:59:31.000Z',
      status: 'silent',
      threadsRead: 12,
      sessionThreads: 84,
      candidates: 3,
      submitted: 0,
      pushed: 0,
      answered: 0,
      conclusion: '没有过门槛的发现',
    }),
    run({
      runId: '20261022-015931',
      startedAt: '2026-10-22T01:59:31.000Z',
      status: 'incomplete',
      threadsRead: 9,
      sessionThreads: 30,
      candidates: null,
      submitted: 0,
      pushed: 0,
      answered: 0,
      conclusion: null,
    }),
    run({
      runId: '20261021-015931',
      startedAt: '2026-10-21T01:59:31.000Z',
      status: 'prepare_failed',
      threadsRead: null,
      reads: null,
      sessionThreads: 0,
      candidates: null,
      submitted: 0,
      pushed: 0,
      answered: 0,
      conclusion: null,
      incompleteReason: 'EEXIST: run directory exists',
    }),
  ],
};

let urls: string[];
beforeEach(() => {
  urls = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    urls.push(String(input));
    return Response.json(RESPONSE);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await act(() => webI18n.changeLanguage('zh-CN'));
});

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/review-runs']}>
      <ReviewRunsPage />
    </MemoryRouter>,
  );
}

function row(runId: string): HTMLElement {
  return document.querySelector(`[data-run="${runId}"]`) as HTMLElement;
}

describe('ReviewRunsPage', () => {
  it('lists the last 30 days of runs with their summary', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: '回顾' })).toBeInTheDocument();
    expect(await screen.findByText('最近 30 天，4 次运行')).toBeInTheDocument();
    expect(screen.getByText('推送 2 条')).toBeInTheDocument();
    expect(screen.getByText('你回答了 1 条')).toBeInTheDocument();
    expect(screen.getByText('2 次未完成')).toBeInTheDocument();
    expect(urls[0]).toBe('/api/runtime-board/hermes/review-runs?days=30');
  });

  it('shows each run with its status, counts, conclusion and a link to its trail', async () => {
    renderPage();
    await screen.findByText('最近 30 天，4 次运行');
    const pushed = within(row('20261025-015931'));
    expect(pushed.getByText('已推送')).toBeInTheDocument();
    expect(pushed.getByText('14 / 95')).toBeInTheDocument();
    expect(pushed.getByText('工作流事项反复被自动审批拦下')).toBeInTheDocument();
    expect(pushed.getByRole('link', { name: '查看' })).toHaveAttribute('href', '/review-runs/20261025-015931');

    const silent = within(row('20261024-015931'));
    expect(silent.getByText('沉默')).toBeInTheDocument();
    expect(silent.getAllByText('—')).toHaveLength(1);

    const incomplete = within(row('20261022-015931'));
    expect(incomplete.getByText('未完成')).toBeInTheDocument();
    expect(incomplete.getByText('运行结束时没有提交运行记录，读到的 9 个线程已记下')).toBeInTheDocument();
    expect(incomplete.getByText('9 / 30')).toBeInTheDocument();

    const failed = within(row('20261021-015931'));
    expect(failed.getByText('准备失败')).toBeInTheDocument();
    expect(failed.getByText('EEXIST: run directory exists')).toBeInTheDocument();
    expect(failed.getAllByText('—')).toHaveLength(5);
  });

  it('renders the same page in the other three languages', async () => {
    renderPage();
    await screen.findByText('最近 30 天，4 次运行');
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByRole('heading', { name: 'Review runs' })).toBeInTheDocument();
    expect(screen.getByText('Last 30 days, 4 runs')).toBeInTheDocument();
    await act(() => webI18n.changeLanguage('zh-HK'));
    expect(screen.getByRole('heading', { name: '回顧' })).toBeInTheDocument();
    await act(() => webI18n.changeLanguage('ja'));
    expect(screen.getByRole('heading', { name: '横断振り返り' })).toBeInTheDocument();
    expect(within(row('20261024-015931')).getByText('見送り')).toBeInTheDocument();
  });

  it('lists runs as cards on a narrow screen and shows the earlier ones on request', async () => {
    const many: ReviewRunsResponse = {
      ...RESPONSE,
      runs: Array.from({ length: 8 }, (_, index) =>
        run({
          runId: `run-${index}`,
          startedAt: `2026-10-${String(20 - index).padStart(2, '0')}T01:59:31.000Z`,
          conclusion: `结论 ${index}`,
        }),
      ),
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(many));
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      renderPage();
      await screen.findByText('结论 0');
      expect(document.querySelectorAll('[data-run]')).toHaveLength(6);
      expect(within(row('run-0')).getByText('读过 14 / 95，候选 4，提交 3，推送 2，回答 1')).toBeInTheDocument();
      expect(row('run-0')).toHaveAttribute('href', '/review-runs/run-0');
      fireEvent.click(screen.getByRole('button', { name: '显示更早的运行（剩余 2 次）' }));
      expect(document.querySelectorAll('[data-run]')).toHaveLength(8);
    } finally {
      window.matchMedia = original;
    }
  });
});
