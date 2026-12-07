import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DevelopmentApprovalsPage from './DevelopmentApprovalsPage';
import { SessionProvider } from '../lib/session-context';

const rows = [
  {
    itemId: 'DEV-1',
    itemTitle: 'Demo item',
    conditionId: 'c1',
    label: '私聊回复的进度消息',
    text: '在私聊里问一个长一点的问题。',
    since: '2026-11-02T08:00:00Z',
    running: true,
  },
  {
    itemId: 'DEV-2',
    itemTitle: 'Other',
    conditionId: 'c9',
    label: null,
    text: '看文件',
    since: '2026-11-03T08:00:00Z',
    running: true,
  },
];

function setup(provider = 'passkey', list = rows, failRead = false) {
  const posts: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/auth/session'))
      return Response.json({ configured: true, authenticated: true, provider, username: 'DemoOwner' });
    if (init?.method === 'POST') {
      posts.push({ url: u, body: JSON.parse(String(init.body)) });
      return Response.json({ item: {} });
    }
    if (failRead && u.endsWith('/confirmations'))
      return Response.json({ error: 'development_list_read_failed' }, { status: 500 });
    return Response.json(u.endsWith('/confirmations') ? list : []);
  });
  render(
    <MemoryRouter initialEntries={['/development/approvals?view=confirmations']}>
      <SessionProvider>
        <DevelopmentApprovalsPage />
      </SessionProvider>
    </MemoryRouter>,
  );
  return posts;
}

afterEach(() => vi.restoreAllMocks());

describe('effect checks tab', () => {
  it('names the three tabs with counts and drops the all-items link', async () => {
    setup();
    expect(await screen.findByRole('button', { name: '效果确认 2' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: '方案审批 0' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '待处理' })).toBeInTheDocument();
    expect(screen.queryByText('全部开发事项')).toBeNull();
  });

  it('lists one row per condition with the plain fallback title', async () => {
    setup();
    const first = await screen.findByText('私聊回复的进度消息');
    expect(first).toBeInTheDocument();
    expect(screen.getByText('请你确认一件事')).toBeInTheDocument();
    const row = first.closest('li')!;
    expect(within(row).getByText('没问题')).toBeInTheDocument();
    expect(within(row).getByText('有问题')).toBeInTheDocument();
    expect(within(row).getByText('免除')).toBeInTheDocument();
    expect(row.textContent).toMatch(/11 月 2 日起/);
  });

  it('confirms with an empty body, and waives or reports with a required reason', async () => {
    const posts = setup();
    const row = (await screen.findByText('私聊回复的进度消息')).closest('li')!;
    await waitFor(() => expect(within(row).getByText('没问题').closest('button')).toBeEnabled());
    fireEvent.click(within(row).getByText('没问题'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: '/api/runtime-board/development/DEV-1/conditions/c1/confirm', body: {} });

    await waitFor(() => expect(within(row).getByText('有问题').closest('button')).toBeEnabled());
    fireEvent.click(within(row).getByText('有问题'));
    const submit = await screen.findByRole('button', { name: '提交并暂停' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('原因'), { target: { value: '进度消息没有出现' } });
    fireEvent.click(submit);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({
      url: '/api/runtime-board/development/DEV-1/conditions/c1/problem',
      body: { reason: '进度消息没有出现' },
    });

    await waitFor(() => expect(within(row).getByText('免除').closest('button')).toBeEnabled());
    fireEvent.click(within(row).getByText('免除'));
    fireEvent.change(await screen.findByLabelText('原因'), { target: { value: '不再需要' } });
    fireEvent.click(screen.getByRole('button', { name: '确认免除' }));
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2].url).toBe('/api/runtime-board/development/DEV-1/conditions/c1/waive');
  });

  it('is read-only on the local entrance', async () => {
    const posts = setup('local');
    const row = (await screen.findByText('私聊回复的进度消息')).closest('li')!;
    for (const name of ['没问题', '有问题', '免除'])
      expect(within(row).getByText(name).closest('button')).toBeDisabled();
    fireEvent.click(within(row).getByText('没问题'));
    expect(posts).toHaveLength(0);
  });

  it('shows the load failure instead of an empty list when the read fails', async () => {
    setup('passkey', [], true);
    expect(await screen.findByRole('alert')).toHaveTextContent(/加载失败|读取失败|失败/);
    expect(screen.queryByText('现在没有要你确认的事')).toBeNull();
  });

  it('says so when nothing waits', async () => {
    setup('passkey', []);
    expect(await screen.findByText('现在没有要你确认的事')).toBeInTheDocument();
  });
});
