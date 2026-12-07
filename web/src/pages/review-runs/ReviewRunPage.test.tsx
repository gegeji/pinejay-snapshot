import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ReviewRunPage from './ReviewRunPage';
import { clock } from './shared';
import type { ReviewItemView, ReviewReadView, ReviewRunDetail } from './types';

const RUN_ID = '20261025-015931';

function item(overrides: Partial<ReviewItemView>): ReviewItemView {
  return {
    id: 'hr-1',
    kind: 'antipattern',
    attribution: 'infrastructure',
    patternKey: 'classifier-blocks-authorized-merge',
    title: '工作流事项反复被自动审批拦下',
    body: '三个开发会话里，Agent 合入或部署前都被自动权限分类器拦下。',
    suggestion: '把事项库的授权记录交给权限检查读取。',
    status: 'useful',
    reason: null,
    regression: false,
    createdAt: '2026-10-25T02:04:02.000Z',
    decidedAt: '2026-10-25T03:00:00.000Z',
    evidence: [
      {
        threadId: 'cc-41',
        index: 41,
        at: '2026-10-23T02:01:00.000Z',
        quote: '合入 PR 被自动分类器拦下了',
        source: 'claude-code',
        title: 'Pinejay 部署与合入',
      },
      {
        threadId: 'cx-17',
        index: 17,
        at: '2026-10-24T02:00:00.000Z',
        quote: '部署命令被权限检查拒绝',
        source: 'codex',
        title: '事项验收',
      },
      {
        threadId: 'cc-88',
        index: 88,
        at: '2026-10-24T05:00:00.000Z',
        quote: '我再授权一次',
        source: 'claude-code',
        title: '合入',
      },
    ],
    threshold: { threads: 3, dates: 2 },
    ...overrides,
  };
}

function read(i: number, overrides: Partial<ReviewReadView> = {}): ReviewReadView {
  return {
    at: new Date(Date.parse('2026-10-25T02:00:05.000Z') + i * 1000).toISOString(),
    tool: 'review_thread_messages',
    params: { thread_id: 'cc-41', from_index: 30, to_index: 60 },
    target: 'claude-code · Pinejay 部署与合入',
    threadId: 'cc-41',
    rows: 31,
    truncated: false,
    error: null,
    ...overrides,
  };
}

const DETAIL: ReviewRunDetail = {
  run: {
    runId: RUN_ID,
    startedAt: '2026-10-25T01:59:31.000Z',
    status: 'pushed',
    legacy: false,
    sessionThreads: 95,
    threadsRead: 3,
    reads: 5,
    candidates: 3,
    submitted: 2,
    pushed: 1,
    answered: 1,
    rejected: 1,
    conclusion: '工作流事项反复被自动审批拦下',
    incompleteReason: null,
    dueAt: '2026-10-25T02:00:00.000Z',
    submittedAt: '2026-10-25T02:03:48.000Z',
    settledAt: '2026-10-25T02:05:00.000Z',
    endedAt: '2026-10-25T02:04:02.000Z',
    bundleSha256: '3f9a'.padEnd(60, '0') + 'c21e',
    digestSha256: null,
    input: {
      weekday: 'Sunday',
      timezone: 'Asia/Shanghai',
      windowStart: '2026-10-19',
      windowEnd: '2026-10-25',
      counts: {
        chronicle_statements: 20,
        chronicle_occurrences: 14,
        feed_briefings: 6,
        session_threads: 95,
        review_items: 31,
      },
      gammaSources: 2,
      sections: [
        { name: 'Chronicle', lines: 40, state: 'ok' },
        { name: 'Feed Context', lines: 1, state: 'omission' },
      ],
      threads: [],
      digestMissing: null,
    },
    judgment: {
      candidates: [
        {
          category: 'antipattern',
          attribution: 'infrastructure',
          patternKey: 'classifier-blocks-authorized-merge',
          title: '工作流事项反复被自动审批拦下',
          threads: ['cc-41', 'cx-17', 'cc-88'],
          outcome: 'submitted',
          reason: null,
        },
        {
          category: 'attention',
          attribution: null,
          patternKey: 'weekend-research',
          title: '周末的研究进度和说过的优先级不符',
          threads: ['cc-41'],
          outcome: 'submitted',
          reason: null,
        },
        {
          category: 'open_loop',
          attribution: null,
          patternKey: 'leftover-checkouts',
          title: '清理残留的验收检出说过要做，一直没有动',
          threads: ['cc-88'],
          outcome: 'already_in_ledger',
          reason: '台账里 10-20 已推送过，回答是“已处理”',
        },
      ],
    },
  },
  items: [
    item({}),
    item({
      id: 'hr-2',
      kind: 'attention',
      attribution: null,
      title: '周末的研究进度和说过的优先级不符',
      status: 'rejected',
      reason: 'attention needs session evidence from 3 threads on 2 dates; got 2 threads on 1 dates',
      evidence: [
        { threadId: 'cc-41', index: 41, at: '2026-10-23T02:01:00.000Z', quote: 'a', source: 'claude-code', title: 't' },
        { threadId: 'cx-17', index: 17, at: '2026-10-23T05:00:00.000Z', quote: 'b', source: 'codex', title: 't' },
      ],
    }),
  ],
  reads: [
    read(0, {
      tool: 'review_bundle_section',
      params: { section: 'Sessions (nMem, last 7 days)', offset: 0 },
      target: 'Sessions (nMem, last 7 days)',
      threadId: null,
      rows: 412,
    }),
    read(1),
    read(2, {
      params: { thread_id: 'cx-17', from_index: 1, to_index: 40 },
      target: 'codex · 事项验收',
      threadId: 'cx-17',
      rows: 40,
      truncated: true,
    }),
    read(3, {
      params: { thread_id: 'cc-88', from_index: null, to_index: null },
      target: 'claude-code · 合入',
      threadId: 'cc-88',
    }),
    read(4, {
      tool: 'review_bundle_section',
      params: { section: 'Talk', offset: 0 },
      target: 'Talk',
      threadId: null,
      rows: 0,
      error: 'no section "Talk"',
    }),
  ],
};

let detail: ReviewRunDetail | null = DETAIL;
afterEach(() => {
  vi.restoreAllMocks();
  detail = DETAIL;
});

function renderPage(runId = RUN_ID) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    detail ? Response.json(detail) : Response.json({ error: 'not-found' }, { status: 404 }),
  );
  return render(
    <MemoryRouter initialEntries={[`/review-runs/${runId}`]}>
      <Routes>
        <Route path="/review-runs/:runId" element={<ReviewRunPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function layer(name: string): HTMLElement {
  return document.querySelector(`[data-layer="${name}"]`) as HTMLElement;
}

describe('ReviewRunPage', () => {
  it('heads the page with the run status, date and counts, and links back to the list', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: '回顾 2026-10-25' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '回顾' })).toHaveAttribute('href', '/review-runs');
    expect(document.querySelector('[data-status="pushed"]')).toHaveTextContent('已推送');
    const facts = within(document.querySelector('[data-run-facts]') as HTMLElement);
    expect(facts.getByText('证据窗').nextElementSibling).toHaveTextContent('10-19 至 10-25');
    expect(facts.getByText('读了线程').nextElementSibling).toHaveTextContent('3 个，共 95 个');
    expect(facts.getByText('候选').nextElementSibling).toHaveTextContent('3');
    expect(facts.getByText('提交').nextElementSibling).toHaveTextContent('2');
    expect(facts.getByText('运行编号').nextElementSibling).toHaveTextContent(RUN_ID);
  });

  it('shows a pushed item with its answer, suggestion, evidence and the Host check', async () => {
    renderPage();
    const card = within((await screen.findByText('推送 1：工作流事项反复被自动审批拦下')).closest('article')!);
    expect(card.getByText('反模式')).toBeInTheDocument();
    expect(card.getByText('归因：基础设施')).toBeInTheDocument();
    expect(card.getByText('你的回答：有用')).toBeInTheDocument();
    expect(card.getByText('把事项库的授权记录交给权限检查读取。')).toBeInTheDocument();
    expect(card.getByText('依据 3 条')).toBeInTheDocument();
    expect(card.getByText('3 个线程')).toBeInTheDocument();
    expect(card.getByText('2 个日期')).toBeInTheDocument();
    expect(card.getByText('Host 核对通过：引文逐字一致，门槛 3 个线程 2 个日期')).toBeInTheDocument();
    expect(card.getByText('「合入 PR 被自动分类器拦下了」')).toBeInTheDocument();
    expect(card.getAllByRole('link', { name: '打开线程' })[0]).toHaveAttribute('href', 'nowledgemem://thread/cc-41');
  });

  it('lists refused items and candidates not submitted, with their reasons', async () => {
    renderPage();
    const section = within((await screen.findByRole('heading', { name: '没有推送的候选' })).closest('section')!);
    expect(section.getByText('Host 拒绝 1')).toBeInTheDocument();
    expect(section.getByText('没有提交 1')).toBeInTheDocument();
    expect(section.getByText('周末的研究进度和说过的优先级不符')).toBeInTheDocument();
    expect(
      section.getByText('attention needs session evidence from 3 threads on 2 dates; got 2 threads on 1 dates'),
    ).toBeInTheDocument();
    expect(section.getByText('台账里 10-20 已推送过，回答是“已处理”')).toBeInTheDocument();
    expect(section.getByText('没收尾的事')).toBeInTheDocument();
  });

  it('draws the trail in four time-stamped layers and expands every read', async () => {
    renderPage();
    await screen.findByRole('heading', { name: '轨迹' });
    expect(screen.getByText('4 层')).toBeInTheDocument();
    expect(screen.getAllByText('用时 4 分 31 秒')).toHaveLength(1);

    const input = layer('input');
    expect(input.closest('li')).toHaveTextContent(clock('2026-10-25T01:59:31.000Z'));
    expect(input).toHaveTextContent('会话 95 个线程');
    expect(input).toHaveTextContent('负反馈聚合 2 个来源');
    expect(input).toHaveTextContent('缺失：Feed Context');
    expect(input).toHaveTextContent('证据包 sha256 3f9a…c21e');

    expect(screen.getByText('读取 5 次')).toBeInTheDocument();
    const reads = within(layer('reads'));
    expect(layer('reads')).toHaveTextContent('3 个线程，证据包 1 节，有 1 次截断');
    expect(reads.getByText('412 行')).toBeInTheDocument();
    expect(reads.getByText('codex · 事项验收 #1–#40')).toBeInTheDocument();
    expect(reads.getByText('截断')).toBeInTheDocument();
    expect(reads.queryByText('出错')).not.toBeInTheDocument();
    fireEvent.click(reads.getByRole('button', { name: '展开全部 5 次读取' }));
    expect(reads.getByText('claude-code · 合入')).toBeInTheDocument();
    expect(reads.getByText('出错')).toBeInTheDocument();
    expect(reads.getByRole('button', { name: '收起' })).toBeInTheDocument();

    expect(
      within(layer('judgment')).getByText('3 个候选：提交 2 个，1 个台账里已处理过，不再提交。'),
    ).toBeInTheDocument();
    expect(within(layer('judgment')).getByText('候选引到的 3 个线程都在读取记录里。')).toBeInTheDocument();
    expect(layer('result')).toHaveTextContent('推送 1 条到 soul');
    expect(layer('result')).toHaveTextContent('Host 拒绝 1 条');
    expect(layer('result')).toHaveTextContent('回答 1 条（有用）');
    expect(layer('result')).toHaveTextContent('用时 4 分 31 秒');
  });

  it('marks a run that ended without its run record as incomplete', async () => {
    detail = {
      ...DETAIL,
      run: { ...DETAIL.run, status: 'incomplete', judgment: null, candidates: null, submittedAt: null },
      items: [],
    };
    renderPage();
    expect(await screen.findByText('未完成')).toBeInTheDocument();
    expect(document.querySelector('[data-status="incomplete"]')).toBeInTheDocument();
    expect(within(layer('judgment')).getByText('运行结束时没有提交运行记录。')).toBeInTheDocument();
    expect(layer('result')).toHaveTextContent('没有提交条目');
  });

  it('shows only the input and its failure for a run whose preparation failed', async () => {
    detail = {
      ...DETAIL,
      run: {
        ...DETAIL.run,
        status: 'prepare_failed',
        judgment: null,
        incompleteReason: 'EEXIST: run directory exists',
        bundleSha256: null,
      },
      items: [],
      reads: [],
    };
    renderPage();
    expect(await screen.findByText('准备失败，没有启动跨会话回顾：EEXIST: run directory exists')).toBeInTheDocument();
    expect(screen.getByText('1 层')).toBeInTheDocument();
    expect(document.querySelector('[data-layer="reads"]')).toBeNull();
  });

  it('shows a run from before the trail with its items and no reads, without errors', async () => {
    detail = {
      run: {
        ...DETAIL.run,
        legacy: true,
        status: 'pushed',
        input: null,
        judgment: null,
        threadsRead: null,
        reads: null,
        candidates: null,
        sessionThreads: null,
        bundleSha256: null,
        submittedAt: null,
        settledAt: null,
      },
      items: [
        item({
          status: 'reported',
          evidence: [{ threadId: 'cc-41', index: 41, at: null, quote: '被拦下', source: 'claude-code', title: null }],
        }),
      ],
      reads: [],
    };
    renderPage();
    expect(await screen.findByText('推送 1：工作流事项反复被自动审批拦下')).toBeInTheDocument();
    expect(screen.queryByText(/读了/)).not.toBeInTheDocument();
    expect(document.querySelector('[data-layer="reads"]')).toBeNull();
    expect(document.querySelector('[data-layer="input"]')).toBeNull();
    expect(layer('result')).toHaveTextContent('推送 1 条到 soul');
    expect(screen.getByText('1 层')).toBeInTheDocument();
  });

  it('says so when the run does not exist', async () => {
    detail = null;
    renderPage('20990101-000000');
    expect(await screen.findByText('没有这次回顾运行')).toBeInTheDocument();
  });
});
