import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ProblemInspection } from './ProblemInspection';
import { webI18n } from '../../i18n';
import type {
  IssueInspection,
  IssueInspectionView,
  InspectionStepPath,
} from '../../../../src/shared/contracts/issue-inspection';

const latest: IssueInspection = {
  issueKey: 'demo',
  inspectedAt: '2026-01-01T12:05:00Z',
  basis: { latestEventId: 'event-demo', occurrenceCount: 2, revision: 'demo-revision' },
  session: 'demo-inspection',
  location: { summary: 'Synthetic runner', components: ['runner'] },
  cause: { status: 'unknown', text: 'The task stopped.', missing: 'An earlier trace' },
  impact: 'One synthetic task did not finish.',
  pattern: 'After a connection timeout',
  relatedWork: ['DEV-demo'],
  action: { needed: true, text: 'Inspect the earlier trace' },
  evidence: ['event-demo', 'src/demo.ts:10'],
  fieldEvidence: { cause: ['event-demo'] },
  path: {
    steps: [
      {
        order: 1,
        at: '2026-01-01T11:59:00Z',
        module: 'Scheduling',
        component: 'scheduler',
        label: 'Schedule',
        action: 'Start task',
        status: 'ok',
        evidence: ['event-demo'],
      },
      {
        order: 2,
        module: 'Execution',
        component: 'runner',
        label: 'Runner',
        action: 'Stop task',
        status: 'broken',
        at: '2026-01-01T12:00:00Z',
        evidence: ['event-demo'],
      },
      {
        order: 3,
        module: 'Delivery',
        component: 'delivery',
        label: 'Report',
        action: 'Report failed',
        status: 'misrecorded',
        evidence: ['event-demo'],
      },
    ],
    edges: [
      { from: 1, to: 2, label: 'Execute', status: 'broken', evidence: ['event-demo'] },
      { from: 1, to: 3, label: 'Report failure', status: 'misrecorded', evidence: ['event-demo'] },
    ],
    after: 'A retry completed.',
  },
};
const base = {
  inspectedAt: '2026-01-01T13:20:00Z',
  session: 'demo-inspection',
  location: { summary: 'Synthetic module', components: ['runner'] },
  impact: 'Synthetic impact.',
  relatedWork: [],
  evidence: ['event-demo'],
  fieldEvidence: { cause: ['event-demo'] },
  details: 'Synthetic technical record',
};
const systemInspection: IssueInspection = {
  ...base,
  relatedWork: [],
  evidence: ['event-demo'],
  issueKey: 'demo',
  basis: { latestEventId: 'event-demo', occurrenceCount: 4, revision: 'demo-revision', format: 3 },
  cause: {
    status: 'partial',
    text: '天气 站点从 18:12 左右连不上，三类天气数据都停止同步。',
    missing: '站点宕机还是网络不通。需要站点日志才能区分。',
  },
  action: { needed: true, text: '检查 天气 站点是否在线、域名和网络是否可达。站点恢复后同步会自动继续。' },
  mergedIssues: [
    { issueKey: 'demo', title: '天气读数同步失败' },
    { issueKey: 'demo-treatments', title: '预警记录同步失败' },
    { issueKey: 'demo-profile', title: '参数同步失败' },
  ],
  path: {
    scale: 'system',
    groups: [{ id: 'net', name: '网络' }],
    nodes: [
      {
        id: 'cgm',
        kind: 'module',
        name: 'Pinejay 天气模块',
        note: '定时向站点拉取三类数据',
        state: 'ok',
        items: [
          { name: '天气读数', state: 'broken' },
          { name: '预警记录', state: 'broken' },
          { name: '参数', state: 'broken' },
        ],
        evidence: ['event-demo'],
      },
      {
        id: 'site',
        kind: 'external',
        name: '天气 站点',
        note: '18:12 起连不上',
        state: 'broken',
        evidence: ['event-demo'],
      },
    ],
    links: [
      {
        from: 'cgm',
        to: 'site',
        label: 'network error',
        state: 'rejected',
        items: ['天气读数', '预警记录', '参数'],
        via: 'net',
        break: '三类请求都在这里断开',
        source: 'event',
        evidence: ['event-demo'],
      },
    ],
    timeline: [
      {
        name: '天气读数',
        cadence: '每 5 分钟',
        lastOkAt: '2026-01-01T10:12:00Z',
        failingSince: '2026-01-01T10:17:00Z',
        lastFailAt: '2026-01-01T13:06:00Z',
      },
      {
        name: '预警记录',
        cadence: '每 5 分钟',
        lastOkAt: '2026-01-01T10:11:00Z',
        failingSince: '2026-01-01T10:16:00Z',
        lastFailAt: '2026-01-01T13:06:00Z',
      },
      {
        name: '参数',
        cadence: '每小时',
        lastOkAt: '2026-01-01T10:06:00Z',
        failingSince: '2026-01-01T11:06:00Z',
        lastFailAt: '2026-01-01T13:06:00Z',
        attempts: ['2026-01-01T11:06:00Z', '2026-01-01T12:06:00Z', '2026-01-01T13:06:00Z'],
      },
    ],
  },
};
const moduleInspection: IssueInspection = {
  ...base,
  relatedWork: [],
  evidence: ['event-demo'],
  issueKey: 'demo',
  basis: { latestEventId: 'event-demo', occurrenceCount: 1, revision: 'demo-revision', format: 3 },
  cause: {
    status: 'partial',
    text: '核查官想修改一条核对请求的备注，但它没有这项权限，写入被拒绝。',
    missing: '核查官为什么选了「修改备注」这个操作。',
  },
  action: {
    needed: true,
    text: '先看请求 #1412 是否已经关闭，关闭了就不用补写。核查官的流程改成用「关闭请求」一次写完说明。',
  },
  path: {
    scale: 'module',
    groups: [{ id: 'chronicle', name: '史库模块（Host）' }],
    nodes: [
      {
        id: 'reviewer',
        kind: 'actor',
        name: '史库核查官',
        note: '修改请求 #1412 的备注',
        state: 'ok',
        evidence: ['event-demo'],
      },
      {
        id: 'entry',
        kind: 'stage',
        name: '写入口：按身份查权限',
        note: '核查官的写权限',
        state: 'broken',
        group: 'chronicle',
        rules: [
          { name: '关闭核对请求', allowed: true },
          { name: '修改核对请求', allowed: false, hit: true },
        ],
        evidence: ['event-demo'],
      },
      {
        id: 'db',
        kind: 'store',
        name: '史库数据库',
        note: '请求 #1412 的备注未改动',
        state: 'skipped',
        group: 'chronicle',
        evidence: ['event-demo'],
      },
    ],
    links: [
      { from: 'reviewer', to: 'entry', label: '写入', state: 'happened', source: 'event', evidence: ['event-demo'] },
      { from: 'entry', to: 'db', label: '没有写入', state: 'skipped', source: 'code', evidence: ['src/demo.ts'] },
      {
        from: 'entry',
        to: 'reviewer',
        label: '返回：没有这项权限',
        state: 'rejected',
        returns: true,
        source: 'event',
        evidence: ['event-demo'],
      },
    ],
  },
};
const codeInspection: IssueInspection = {
  ...moduleInspection,
  cause: { status: 'known', text: '时间窗口的结束值早于开始值，查询总是返回空结果。' },
  path: {
    scale: 'code',
    nodes: [
      { id: 'caller', kind: 'function', name: '整理每日摘要', state: 'ok', evidence: ['event-demo'] },
      {
        id: 'check',
        kind: 'function',
        name: '检查时间窗口',
        note: '结束早于开始',
        state: 'broken',
        evidence: ['event-demo'],
      },
      { id: 'query', kind: 'function', name: '读取记录', state: 'skipped', evidence: ['event-demo'] },
    ],
    links: [
      { from: 'caller', to: 'check', state: 'happened', source: 'event', evidence: ['event-demo'] },
      { from: 'check', to: 'query', state: 'skipped', source: 'code', evidence: ['src/demo.ts'] },
    ],
  },
};
function setup(
  view: IssueInspectionView = { latest: null, run: null, newOccurrences: 0, latestBy: null, history: [] },
  postStatus = 202,
  postBody: unknown = { status: 'running' },
  automatic = true,
) {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'POST') return Response.json(postBody, { status: postStatus });
    return Response.json(view);
  });
  render(
    <MemoryRouter>
      <ProblemInspection
        issueKey="demo"
        automatic={automatic}
        technical={(found) => (found ? <p data-technical>{found.location.summary}</p> : null)}
      />
    </MemoryRouter>,
  );
  return fetch;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => {
    await webI18n.changeLanguage('zh-CN');
  });
});
describe('problem inspection', () => {
  it('shows the pending state without inventing findings', async () => {
    setup();
    expect(await screen.findByText('尚未核查，结论将在巡查完成后显示。')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '出错路径' })).toBeNull();
  });
  it('offers a manual start for problems the scan does not pick up', async () => {
    setup(undefined, 202, { status: 'running' }, false);
    expect(await screen.findByText('尚未核查。这类问题不会自动核查，需要时点开始核查。')).toBeInTheDocument();
    expect(screen.queryByText('尚未核查，结论将在巡查完成后显示。')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: '开始核查' })).toBeEnabled());
  });
  it('hands the latest conclusion to the technical record that follows the findings', async () => {
    setup({ latest, run: null, newOccurrences: 0, latestBy: null, history: [] });
    expect(await screen.findByText('Synthetic runner')).toHaveAttribute('data-technical');
    expect(document.querySelector('details')).toBeNull();
  });
  it('keeps previous findings visible while a new inspection runs', async () => {
    setup({
      latest,
      latestBy: null,
      history: [],
      run: { status: 'running', startedAt: latest.inspectedAt, finishedAt: null, error: null },
      newOccurrences: 3,
    });
    expect(await screen.findByText(/正在核查，完成后自动更新。/)).toBeInTheDocument();
    expect(screen.getByText(/开始时间/)).toHaveAttribute('datetime', latest.inspectedAt);
    expect(screen.getByText('Synthetic runner')).toBeInTheDocument();
    expect(screen.getByText(/结论生成后又发生 3 次/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新核查' })).toBeDisabled();
    expect(document.querySelector('[data-path-edge="1-3"]')).toHaveTextContent('Report failure');
  });
  it('lays recorded steps out in order with each time on the connector after its step', async () => {
    const legacy = latest.path as InspectionStepPath;
    const path = {
      ...legacy,
      steps: legacy.steps.map((step) => ({ ...step, order: step.order * 10 })),
      edges: legacy.edges.map((edge) => ({ ...edge, from: edge.from * 10, to: edge.to * 10 })),
    };
    setup({ latest: { ...latest, path }, run: null, newOccurrences: 0, latestBy: null, history: [] });
    await screen.findByText('Synthetic runner');
    const cards = [...document.querySelectorAll('[data-path-step]')].map((el) => el.getAttribute('data-path-step'));
    expect(cards).toEqual(['10', '20', '30']);
    expect(document.querySelector('[data-path-step="10"] time')).toHaveAttribute('datetime', '2026-01-01T11:59:00Z');
    expect(document.querySelector('[data-path-edge="10-20"] time')).toHaveAttribute('datetime', '2026-01-01T11:59:00Z');
    expect(document.querySelector('[data-path-step="20"] time')).toHaveAttribute('datetime', '2026-01-01T12:00:00Z');
    expect(document.querySelector('[data-path-step="30"] time')).toBeNull();
    expect(document.querySelector('[data-path-edge="10-30"]')).toHaveTextContent('Report failure');
    expect(document.querySelector('[data-path-edge="10-30"] time')).toBeNull();
  });
  it('shows missing evidence and failure without exposing raw diagnostics', async () => {
    setup({
      latest,
      latestBy: null,
      history: [],
      run: {
        status: 'failed',
        startedAt: latest.inspectedAt,
        finishedAt: latest.inspectedAt,
        error: 'PRIVATE RAW DIAGNOSTIC',
      },
      newOccurrences: 0,
    });
    expect(await screen.findByText('本次核查未完成，可以重试。')).toBeInTheDocument();
    expect(screen.getByText(/An earlier trace/)).toBeInTheDocument();
    expect(screen.queryByText('PRIVATE RAW DIAGNOSTIC')).toBeNull();
  });
  it.each([
    [403, {}, '请先通过网站登录，再发起核查。'],
    [409, { status: 'paused' }, '巡查已暂停。'],
    [409, { status: 'daily_limit' }, '今天的巡查次数已达上限。'],
    [409, { status: 'unavailable' }, '巡查暂不可用，请稍后重试。'],
  ] as const)('explains a %s refusal', async (status, body, text) => {
    setup(undefined, status, body);
    const button = await screen.findByRole('button', { name: '开始核查' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });
  it('refreshes after a request and suppresses double clicks', async () => {
    const fetch = setup();
    const button = screen.getByRole('button', { name: '开始核查' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1));
    await waitFor(() => expect(fetch.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
  });
  it('names the inspector and model of the latest conclusion and folds the earlier inspections', async () => {
    setup({
      latest,
      latestBy: { automatic: true, model: 'synthetic-model-b' },
      history: [
        { inspectedAt: '2025-12-31T14:20:00Z', summary: 'Earlier cause', automatic: false, model: 'synthetic-model-a' },
        { inspectedAt: '2025-12-30T09:41:00Z', summary: 'Oldest cause', automatic: true, model: null },
      ],
      run: null,
      newOccurrences: 0,
    });
    await screen.findByText('Synthetic runner');
    expect(screen.getByText('核查者').nextSibling).toHaveTextContent('问题核查 agent');
    expect(screen.getByText('模型').nextSibling).toHaveTextContent('synthetic-model-b');
    expect(screen.queryByText('Earlier cause')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '历次核查 2 次' }));
    expect(screen.getByText('Earlier cause')).toBeInTheDocument();
    expect(screen.getByText('synthetic-model-a')).toBeInTheDocument();
    expect(screen.getByText('Oldest cause').parentElement).toHaveTextContent('模型未记录');
  });
  it('shows an old conclusion without a model as not recorded and hides history when there is none', async () => {
    setup({ latest, latestBy: { automatic: false, model: null }, history: [], run: null, newOccurrences: 0 });
    await screen.findByText('Synthetic runner');
    expect(screen.getByText('模型').nextSibling).toHaveTextContent('模型未记录');
    expect(screen.queryByRole('button', { name: /历次核查/ })).toBeNull();
  });
  it('translates all controls while preserving the recorded findings', async () => {
    setup({ latest, run: null, newOccurrences: 0, latestBy: null, history: [] });
    await screen.findByText('Synthetic runner');
    for (const [locale, title, button] of [
      ['en', 'Inspection findings', 'Inspect again'],
      ['zh-HK', '核查結論', '重新核查'],
      ['ja', '調査結果', '再調査'],
    ] as const) {
      await act(async () => {
        await webI18n.changeLanguage(locale);
      });
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: button })).toBeEnabled();
      expect(screen.getByText('Synthetic runner')).toBeInTheDocument();
    }
  });
  it('leads with the conclusion and draws a system scale path with one break and a timeline', async () => {
    setup({ latest: systemInspection, run: null, newOccurrences: 0, latestBy: null, history: [] });
    expect(await screen.findByText(systemInspection.cause.text)).toBeInTheDocument();
    expect(screen.getByText('还不知道').nextSibling).toHaveTextContent(systemInspection.cause.missing!);
    expect(
      screen.getByText(/同一时段的 3 个问题合在一起核查：天气读数同步失败、预警记录同步失败、参数同步失败/),
    ).toBeInTheDocument();
    const module = document.querySelector('[data-path-node="cgm"]')!;
    expect(module.querySelectorAll('li')).toHaveLength(3);
    expect(document.querySelector('[data-path-node="site"]')).toHaveTextContent('外部服务');
    const link = document.querySelector('[data-path-link="cgm-site"]')!;
    expect(link.querySelectorAll('circle')).toHaveLength(1);
    expect(link).toHaveTextContent('三类请求都在这里断开');
    expect(screen.getByText('网络')).toBeInTheDocument();
    expect(screen.getByText('断开的请求')).toBeInTheDocument();
    expect(screen.getByText('没有到达')).toBeInTheDocument();
    expect(screen.queryByText('实际发生')).toBeNull();
    const timeline = document.querySelector('[data-path-timeline]')!;
    expect(timeline.querySelectorAll('[data-timeline-row]')).toHaveLength(3);
    expect(timeline.querySelector('[data-timeline-row="参数"]')!.querySelectorAll('circle')).toHaveLength(4);
    expect(timeline).toHaveTextContent(/最后一次成功/);
    expect(timeline).toHaveTextContent(/仍在失败/);
  });
  it('draws module scale stages with the deciding rule, skipped stages and the returned rejection', async () => {
    setup({ latest: moduleInspection, run: null, newOccurrences: 0, latestBy: null, history: [] });
    await screen.findByText(moduleInspection.cause.text);
    const stage = document.querySelector('[data-path-node="entry"]')!;
    expect(stage.querySelector('[data-rule-hit]')).toHaveTextContent('修改核对请求不允许');
    expect(stage).toHaveTextContent('关闭核对请求允许');
    expect(document.querySelector('[data-path-node="db"]')).toHaveClass('border-dashed');
    expect(document.querySelector('[data-path-link="entry-reviewer"]')).toHaveTextContent('返回：没有这项权限');
    for (const label of ['实际发生', '被拒绝', '没有执行']) expect(screen.getByText(label)).toBeInTheDocument();
    expect(document.querySelector('[data-path-timeline]')).toBeNull();
    expect(screen.queryByText(/合在一起核查/)).toBeNull();
  });
  it('draws code scale as function calls with the same flow', async () => {
    setup({ latest: codeInspection, run: null, newOccurrences: 0, latestBy: null, history: [] });
    await screen.findByText(codeInspection.cause.text);
    expect(document.querySelectorAll('[data-path-node]')).toHaveLength(3);
    expect(document.querySelector('[data-path-node="check"]')).toHaveTextContent('函数');
    expect(document.querySelector('[data-path-node="check"]')).toHaveClass('border-danger-text');
  });
  it('keeps rendering conclusions stored before the path was drawn by scale', async () => {
    setup({ latest, run: null, newOccurrences: 0, latestBy: null, history: [] });
    await screen.findByText(latest.cause.text);
    expect(screen.getByRole('heading', { name: '核查结论' })).toBeInTheDocument();
    expect(document.querySelector('[data-path-step="1"]')).toHaveTextContent('Schedule');
    expect(document.querySelector('[data-path-scale]')).toBeNull();
  });
});
