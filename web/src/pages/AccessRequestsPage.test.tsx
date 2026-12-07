import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { accessRequestsZhCN } from '../../../src/shared/i18n/access-requests-copy';
import AccessRequestsPage from './AccessRequestsPage';

const { session } = vi.hoisted(() => ({
  session: { current: { loading: false, authenticated: true, provider: 'passkey' } as Record<string, unknown> },
}));
vi.mock('../lib/session-context', () => ({ useSessionContext: () => session.current }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  session.current = { loading: false, authenticated: true, provider: 'passkey' };
});

const VIEW = {
  pending: [
    {
      messagingGroupId: 'mg-dm',
      channelType: 'telegram',
      chatKind: 'dm',
      chatName: 'Patrick Murphy',
      senderName: 'Patrick Murphy',
      firstMessage: 'Hi, are you Gemini?',
      createdAt: '2020-01-01T08:12:00Z',
    },
    {
      messagingGroupId: 'mg-group',
      channelType: 'telegram',
      chatKind: 'group',
      chatName: '周末读书会',
      senderName: 'Alex Chen',
      firstMessage: '@pinejay 帮我们整理书单',
      createdAt: '2020-01-01T08:12:00Z',
    },
  ],
  records: [
    record('r1', 'card-sent'),
    record('r2', 'card-limit'),
    record('r3', 'ignored', { laterMessages: 3 }),
    record('r4', 'ignored', { laterMessages: 0 }),
    record('r5', 'connected', { agentName: '访客' }),
    record('r6', 'approve-refused'),
  ],
  agents: [{ id: 'guest', name: '访客智能体', tools: 'none' }],
  cardsToday: 2,
  cardLimit: 3,
};

function record(id: string, outcome: string, over: Record<string, unknown> = {}) {
  return {
    id,
    occurredAt: '2020-01-01T08:12:00Z',
    outcome,
    messagingGroupId: 'mg-dm',
    channelType: 'telegram',
    chatKind: 'dm',
    senderName: 'Patrick Murphy',
    agentGroupId: null,
    agentName: null,
    laterMessages: null,
    ...over,
  };
}

function setup(view = VIEW, writeStatus = 200, writeBody: unknown = { ok: true }, path = '/access-requests') {
  const posts: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return Response.json(writeBody, { status: writeStatus });
    }
    return Response.json(view);
  });
  render(
    <MemoryRouter initialEntries={[path]}>
      <AccessRequestsPage />
    </MemoryRouter>,
  );
  return posts;
}

describe('AccessRequestsPage', () => {
  it('lists pending requests with kind tag and first message, and the card counter', async () => {
    setup();
    const rows = await screen.findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('Patrick Murphy')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('私信')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Hi, are you Gemini?')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('群')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Alex Chen：@pinejay 帮我们整理书单')).toBeInTheDocument();
    expect(screen.getAllByText('Telegram').length).toBeGreaterThan(0);
    expect(screen.getByText('今天已发卡片 2 / 3')).toBeInTheDocument();
  });

  it('preselects the guest agent and posts it', async () => {
    const posts = setup();
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '接入' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('接入 Patrick Murphy 的私信')).toBeInTheDocument();
    expect(within(dialog).getByText('只能聊天')).toBeInTheDocument();
    const radios = within(dialog).getAllByRole('radio');
    expect(radios).toHaveLength(1);
    expect(radios[0]).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: '接入' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      url: '/api/access-requests/connect',
      body: { messagingGroupId: 'mg-dm', agentGroupId: 'guest' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('rereads the agents after a refused connect and drops the choice that went away', async () => {
    let view = VIEW;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') {
        view = { ...VIEW, agents: [] };
        return Response.json({ error: 'agent_unavailable' }, { status: 409 });
      }
      return Response.json(view);
    });
    render(
      <MemoryRouter initialEntries={['/access-requests']}>
        <AccessRequestsPage />
      </MemoryRouter>,
    );
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '接入' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '接入' }));
    expect(await within(dialog).findByText('这个智能体已不可选。')).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).queryByText('访客智能体')).toBeNull());
    expect(within(dialog).getByRole('button', { name: '接入' })).toBeDisabled();
  });

  it('closes the dialog when the request was handled elsewhere', async () => {
    setup(VIEW, 404, { error: 'not_pending' });
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '接入' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '接入' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('这条请求已经处理过了。')).toBeInTheDocument();
  });

  it('posts ignore for the row', async () => {
    const posts = setup();
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[1]!).getByRole('button', { name: '忽略' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: '/api/access-requests/ignore', body: { messagingGroupId: 'mg-group' } });
  });

  it('keeps the dialog open and says login is needed on website_login_required', async () => {
    setup(VIEW, 403, { error: 'website_login_required' });
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '接入' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '接入' }));
    expect(await within(dialog).findByText('接入和忽略需要用通行密钥登入网站。')).toBeInTheDocument();
  });

  it('keeps the dialog open and says access is denied on access_denied', async () => {
    setup(VIEW, 403, { error: 'access_denied' });
    const rows = await screen.findAllByRole('listitem');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '接入' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '接入' }));
    expect(await within(dialog).findByText(accessRequestsZhCN.accessRequests.denied)).toBeInTheDocument();
    expect(within(dialog).queryByText(accessRequestsZhCN.accessRequests.login)).toBeNull();
  });

  it('disables actions without a website session', async () => {
    session.current = { loading: false, authenticated: false };
    setup();
    const rows = await screen.findAllByRole('listitem');
    expect(within(rows[0]!).getByRole('button', { name: '接入' })).toBeDisabled();
    expect(screen.getByText('接入和忽略需要用通行密钥登入网站。')).toBeInTheDocument();
  });

  it('disables actions for a website session without a passkey', async () => {
    session.current = { loading: false, authenticated: true, provider: 'totp' };
    setup();
    const rows = await screen.findAllByRole('listitem');
    expect(within(rows[0]!).getByRole('button', { name: '忽略' })).toBeDisabled();
    expect(screen.getByText('接入和忽略需要用通行密钥登入网站。')).toBeInTheDocument();
  });

  it('shows the empty line when nothing is pending', async () => {
    setup({ ...VIEW, pending: [] });
    expect(await screen.findByText('没有待确认的接入请求')).toBeInTheDocument();
  });

  it('switches to records and renders each outcome', async () => {
    setup();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByRole('button', { name: '记录' }));
    expect(await screen.findByText('发了卡片')).toBeInTheDocument();
    expect(screen.getByText('今天卡片已满，没发卡片')).toBeInTheDocument();
    expect(screen.getByText('忽略后又来 3 条')).toBeInTheDocument();
    expect(screen.getByText('已忽略')).toBeInTheDocument();
    expect(screen.getByText('接入到访客')).toBeInTheDocument();
    expect(screen.getByText('旧卡片上点了接入，没有接入')).toBeInTheDocument();
    expect(screen.getAllByText('Patrick Murphy，私信').length).toBe(6);
    expect(screen.getByRole('button', { name: /待确认/ })).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByRole('button', { name: /待确认/ }));
    expect(await screen.findByText('Hi, are you Gemini?')).toBeInTheDocument();
  });

  it('opens on the records tab from the URL and shows its empty line', async () => {
    setup({ ...VIEW, records: [] }, 200, {}, '/access-requests?tab=records');
    expect(await screen.findByText('最近 30 天没有记录')).toBeInTheDocument();
  });
});
