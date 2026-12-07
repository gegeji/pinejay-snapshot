import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DevelopmentApprovalsPage from './DevelopmentApprovalsPage';
import { AppSidebar } from '../components/AppSidebar';
import { message } from '../../../src/shared/i18n/messages';
import { SessionProvider } from '../lib/session-context';
import type { WorkItem } from '../../../src/extensions/development/types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const item: WorkItem = {
  id: 'DEV-review',
  title: '工作项改用网页授权',
  kind: 'bug',
  status: 'designed',
  module: 'workflow',
  purpose: '用户从网站批准任务',
  impact: '减少重复授权',
  description: '保留登记修正的授权',
  acceptance: [{ id: 'c1', text: '旧方案不能批准新版本', check: 'code', state: 'open' }],
  dependencies: [],
  sources: [],
  testPaths: [],
  priority: 0,
  authorizedBy: null,
  reason: null,
  revision: null,
  integratedRevision: null,
  createdAt: '2026-10-19T12:00:00Z',
  updatedAt: '2026-10-19T12:00:00Z',
  design: {
    size: 'large',
    scope: ['src/development'],
    plan: 'docs/proposals/example.md',
    planContent: '当时提交的完整方案',
    topic: 'example',
  },
  approval: { id: 'request-1', status: 'pending', requestedAt: '2026-10-19T12:00:00Z' },
};
function setup(
  options: {
    provider?: string;
    fail?: number;
    rows?: WorkItem[];
    withSidebar?: boolean;
    sessionAnswered?: Promise<void>;
  } = {},
) {
  let pending = options.rows ?? [item];
  const history: WorkItem[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/api/auth/session')) {
      await options.sessionAnswered;
      return Response.json({
        configured: true,
        authenticated: true,
        provider: options.provider ?? 'passkey',
        username: 'DemoOwner',
      });
    }
    if (init?.method === 'POST') {
      if (options.fail) return Response.json({ error: 'approval_changed' }, { status: options.fail });
      const body = JSON.parse(String(init.body));
      const decided = pending.find((row) => String(url).includes(encodeURIComponent(row.id))) ?? item;
      history.push({
        ...decided,
        approval: {
          ...item.approval!,
          status: body.decision,
          reason: body.reason,
          decidedBy: 'DemoOwner',
          decidedAt: '2026-10-19T13:00:00Z',
        },
      });
      pending = [];
      return Response.json(history[0]);
    }
    if (String(url).includes('/confirmations')) return Response.json([]);
    return Response.json(String(url).includes('view=processed') ? history : pending);
  });
  render(
    <MemoryRouter>
      <SessionProvider>
        {options.withSidebar ? (
          <AppSidebar hostStatus={{ state: 'healthy', label: message('shell.host.healthy', { n: 0 }) }} />
        ) : null}
        <DevelopmentApprovalsPage />
      </SessionProvider>
    </MemoryRouter>,
  );
  return fetch;
}

async function enabledButton(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const button = screen.getByRole('button', { name });
    expect(button).toBeEnabled();
    return button;
  });
}

describe('development website approval', () => {
  it('a Telegram decision closes the open rejection dialog and keeps the next item selectable without auto-selecting it', async () => {
    let push: ((event: MessageEvent) => void) | undefined;
    vi.stubGlobal(
      'EventSource',
      class {
        set onmessage(value: (event: MessageEvent) => void) {
          push = value;
        }
        close() {}
      },
    );
    const second = { ...item, id: 'DEV-second', title: '另一项方案', approval: { ...item.approval!, id: 'request-2' } };
    const rows = [item, second];
    const fetch = setup({ rows });
    fireEvent.click(await enabledButton('拒绝'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    rows.splice(0, 1);
    act(() => push?.({ data: JSON.stringify({ type: 'development-approvals-dirty' }) } as MessageEvent));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: '批准实施' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /另一项方案/ }));
    expect(await screen.findByRole('button', { name: '批准实施' })).toBeEnabled();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });
  it('reviews the saved plan and approves its exact request without supplying an actor', async () => {
    const fetch = setup();
    expect(await screen.findByText('当时提交的完整方案')).toBeInTheDocument();
    fireEvent.click(await enabledButton('批准实施'));
    expect(await screen.findByText('已批准实施')).toBeInTheDocument();
    expect(await screen.findByText('暂无待审批事项')).toBeInTheDocument();
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[0]).toBe('/api/runtime-board/development/DEV-review/approval');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ requestId: 'request-1', decision: 'approved' });
    fireEvent.click(screen.getByRole('button', { name: /^已处理/ }));
    expect(await screen.findByText(/由 DemoOwner 于 .* 处理/)).toBeInTheDocument();
    expect(screen.getByText('当时提交的完整方案')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '批准实施' })).toBeNull();
  });

  it('allows cancellation without mutation and records optional rejection reason', async () => {
    const fetch = setup();
    fireEvent.click(await enabledButton('拒绝'));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('拒绝原因（可选）'), { target: { value: '先说明验收方式' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认拒绝' }));
    expect(await screen.findByText('已拒绝这份方案')).toBeInTheDocument();
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      requestId: 'request-1',
      decision: 'rejected',
      reason: '先说明验收方式',
    });
    fireEvent.click(screen.getByRole('button', { name: '查看已处理记录' }));
    expect(await screen.findByText('先说明验收方式')).toBeInTheDocument();
  });

  it('blocks a changed request until a new plan is fetched and reviewed', async () => {
    const fetch = setup({
      fail: 409,
      rows: [
        item,
        { ...item, id: 'DEV-other', title: '另一项任务', approval: { ...item.approval!, id: 'request-other' } },
      ],
    });
    fireEvent.click(await enabledButton('批准实施'));
    expect(await screen.findByText('方案已变更，请重新查看后批准。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '批准实施' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /另一项任务/ }));
    expect(screen.queryByText('方案已变更，请重新查看后批准。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /工作项改用网页授权/ }));
    expect(screen.getByRole('button', { name: '刷新方案' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '批准实施' })).toBeDisabled();
    fetch.mockImplementation(async () =>
      Response.json([
        {
          ...item,
          design: { ...item.design!, planContent: '修改后的方案' },
          approval: { ...item.approval!, id: 'request-2' },
        },
      ]),
    );
    fireEvent.click(screen.getByRole('button', { name: '刷新方案' }));
    expect(await screen.findByText('修改后的方案')).toBeInTheDocument();
    expect(screen.queryByText('方案已变更，请重新查看后批准。')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: '批准实施' })).toBeEnabled());
  });

  it('keeps the request and rejection text available when the operation fails', async () => {
    setup({ fail: 500 });
    fireEvent.click(await enabledButton('拒绝'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('拒绝原因（可选）'), { target: { value: '需要补充范围' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认拒绝' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('操作未完成，请重试。');
    expect(within(dialog).getByLabelText('拒绝原因（可选）')).toHaveValue('需要补充范围');
    expect(within(dialog).getByRole('button', { name: '确认拒绝' })).toBeEnabled();
  });

  it('does not ask a signed-in user to log in while the session is still being probed', async () => {
    let answer!: () => void;
    setup({ sessionAnswered: new Promise((resolve) => (answer = resolve)) });
    expect(await screen.findByRole('button', { name: '批准实施' })).toBeDisabled();
    expect(screen.queryByText('请从网站登录后批准。')).toBeNull();

    answer();
    await waitFor(() => expect(screen.getByRole('button', { name: '批准实施' })).toBeEnabled());
  });

  it('does not offer approval to the local unauthenticated entry', async () => {
    setup({ provider: 'local' });
    expect(await screen.findByText('请从网站登录后批准。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '批准实施' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled();
  });
});

it('shows the brief first and keeps the full plan folded until asked', async () => {
  setup({
    rows: [
      {
        ...item,
        design: { ...item.design!, brief: '改两处按钮；无待决问题。', planContent: '## Fields\n\nlong plan' },
      },
    ],
  });
  const brief = await screen.findByText('改两处按钮；无待决问题。');
  const plan = document.querySelector('details[data-plan]') as HTMLDetailsElement;
  expect(brief.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(plan.open).toBe(false);
  expect(plan.querySelector('summary')).toHaveTextContent('查看完整方案');
});

it('shows the brief a processed decision was made on', async () => {
  setup({ rows: [{ ...item, design: { ...item.design!, brief: '当时看到的要点' } }] });
  fireEvent.click(await enabledButton('批准实施'));
  expect(await screen.findByText('已批准实施')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /^已处理/ }));
  expect(await screen.findByText('当时看到的要点')).toBeInTheDocument();
  expect((document.querySelector('details[data-plan]') as HTMLDetailsElement).open).toBe(false);
});

it('keeps the plan open for a request from before briefs', async () => {
  setup({ rows: [{ ...item, design: { ...item.design!, brief: undefined } }] });
  await screen.findByRole('heading', { name: item.title });
  expect(document.querySelector('[data-brief]')).toBeNull();
  expect((document.querySelector('details[data-plan]') as HTMLDetailsElement).open).toBe(true);
});

it('renders the approved Markdown snapshot, acceptance and section directory', async () => {
  setup({
    rows: [
      {
        ...item,
        description: '**Readable description**',
        acceptance: [{ id: 'c1', text: 'Use `code`', check: 'code', state: 'open' }],
        design: {
          ...item.design!,
          planContent: '## Fields\n\n| Name |\n|---|\n| value |\n\n## Tests\n\n```js\nrun();\n```',
        },
      },
    ],
  });
  expect(await screen.findByRole('heading', { name: 'Fields' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Fields' })).toHaveAttribute('href', expect.stringContaining('section-1'));
  expect(screen.getByRole('table')).toHaveTextContent('value');
  expect(screen.getByText('Readable description').tagName).toBe('STRONG');
  expect(screen.getByText('code').tagName).toBe('CODE');
});

describe('background refresh', () => {
  const pendingCalls = (fetch: ReturnType<typeof setup>) =>
    fetch.mock.calls.filter(([url]) => String(url) === '/api/runtime-board/development/approvals').length;

  it('keeps the queue and its decision buttons in place while a refresh is in flight', async () => {
    let push: ((event: MessageEvent) => void) | undefined;
    vi.stubGlobal(
      'EventSource',
      class {
        set onmessage(value: (event: MessageEvent) => void) {
          push = value;
        }
        close() {}
      },
    );
    const fetch = setup();
    const approve = await enabledButton('批准实施');
    let release: (() => void) | undefined;
    const base = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, init) => {
      if (String(url) === '/api/runtime-board/development/approvals')
        await new Promise<void>((resolve) => (release = resolve));
      return base(url, init);
    });
    act(() => push?.({ data: JSON.stringify({ type: 'development-approvals-dirty' }) } as MessageEvent));
    await waitFor(() => expect(release).toBeDefined());
    expect(screen.queryByText('待审批事项加载中…')).toBeNull();
    expect(screen.getByText('当时提交的完整方案')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '批准实施' })).toBe(approve);
    expect(approve).toBeEnabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
    await act(async () => release?.());
    expect(screen.getByRole('button', { name: '批准实施' })).toBeEnabled();
    expect(screen.queryByText('待审批事项加载中…')).toBeNull();
  });

  it('shares one request per trigger between the page and the sidebar count', async () => {
    let push: ((event: MessageEvent) => void) | undefined;
    vi.stubGlobal(
      'EventSource',
      class {
        set onmessage(value: (event: MessageEvent) => void) {
          push = value;
        }
        close() {}
      },
    );
    const fetch = setup({ withSidebar: true });
    await enabledButton('批准实施');
    expect(screen.getAllByLabelText('1 项')).not.toHaveLength(0);
    expect(pendingCalls(fetch)).toBe(1);
    await act(async () => push?.({ data: JSON.stringify({ type: 'development-approvals-dirty' }) } as MessageEvent));
    await waitFor(() => expect(pendingCalls(fetch)).toBe(2));
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(pendingCalls(fetch)).toBe(3));
    fireEvent.click(screen.getByRole('button', { name: '批准实施' }));
    expect(await screen.findByText('暂无待审批事项')).toBeInTheDocument();
    expect(pendingCalls(fetch)).toBe(4);
    expect(screen.queryByLabelText('1 项')).toBeNull();
  });

  it('keeps each tab labelled and counted whichever view is open', async () => {
    const processedItem = {
      ...item,
      id: 'DEV-done',
      title: '已处理的方案',
      approval: {
        ...item.approval!,
        id: 'request-0',
        status: 'approved' as const,
        decidedBy: 'DemoOwner',
        decidedAt: '2026-10-19T13:00:00Z',
      },
    };
    const second = { ...item, id: 'DEV-second', title: '另一项方案', approval: { ...item.approval!, id: 'request-2' } };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/session'))
        return Response.json({ configured: true, authenticated: true, provider: 'passkey', username: 'DemoOwner' });
      if (String(url).includes('/confirmations')) return Response.json([]);
      return Response.json(String(url).includes('view=processed') ? [processedItem] : [item, second]);
    });
    render(
      <MemoryRouter>
        <SessionProvider>
          <DevelopmentApprovalsPage />
        </SessionProvider>
      </MemoryRouter>,
    );
    const pending = await screen.findByRole('button', { name: '方案审批 2' });
    const done = await screen.findByRole('button', { name: '已处理 1' });
    expect(pending).toHaveAttribute('aria-current', 'page');
    expect(done).not.toHaveAttribute('aria-current');
    fireEvent.click(done);
    expect(await screen.findByRole('heading', { name: '已处理的方案' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '方案审批 2' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: '已处理 1' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: '方案审批 2' }));
    expect(await screen.findByRole('button', { name: /另一项方案/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '方案审批 2' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('2 份方案已提交，等待你批准')).toBeInTheDocument();
  });

  it('opens a request from the queue and returns to it with the back link', async () => {
    setup();
    await enabledButton('批准实施');
    fireEvent.click(screen.getByRole('button', { name: /工作项改用网页授权/ }));
    fireEvent.click(document.querySelector('[data-back-link]')!);
    expect(screen.getByRole('button', { name: /工作项改用网页授权/ })).toHaveAttribute('aria-pressed', 'true');
  });
});
