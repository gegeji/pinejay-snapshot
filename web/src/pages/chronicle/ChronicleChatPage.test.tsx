import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import ChronicleChatPage from './ChronicleChatPage';

function renderChat() {
  return render(<ChronicleChatPage />);
}

class FakeEventSource {
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {}
  close() {}
}

afterEach(() => vi.restoreAllMocks());

function stubFetch(map: Record<string, unknown>): void {
  let sent = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string }) => {
      if (url === '/api/chronicle/conversations' && (!init || init.method !== 'POST')) {
        return { ok: true, status: 200, json: async () => map.list ?? { conversations: [] } };
      }
      if (url.endsWith('/messages') && (!init || init.method === 'GET' || !init.method)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: (sent ? map.messagesAfterSend : null) ?? map.messages ?? [] }),
        };
      }
      if (url.endsWith('/messages') && init?.method === 'POST') {
        sent = true;
        return { ok: true, status: 202, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 202, json: async () => ({ ok: true }) };
    }),
  );
  vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
}

describe('ChronicleChatPage', () => {
  it('renders the conversation sidebar from the API', async () => {
    stubFetch({
      list: { conversations: [{ thread_id: 'a', title: '本月事件', created_at: 't', last_active_at: 't' }] },
    });
    renderChat();
    expect(await screen.findByText('本月事件')).toBeInTheDocument();
  });

  it('renders conversation items as accessible buttons', async () => {
    stubFetch({
      list: { conversations: [{ thread_id: 'a', title: '本月事件', created_at: 't', last_active_at: 't' }] },
    });
    renderChat();
    const item = await screen.findByText('本月事件');
    expect(item.closest('button')).not.toBeNull();
  });

  it('shows the list or the open conversation on a narrow screen, with a way back to the list', async () => {
    stubFetch({
      list: { conversations: [{ thread_id: 'a', title: '本月事件', created_at: 't', last_active_at: 't' }] },
    });
    renderChat();
    const item = (await screen.findByText('本月事件')).closest('button')!;
    const rail = screen.getByRole('complementary');
    const thread = rail.nextElementSibling!;
    expect(rail.className).not.toContain('max-md:hidden');
    expect(thread.className).toContain('max-md:hidden');
    await userEvent.click(item);
    expect(rail.className).toContain('max-md:hidden');
    expect(thread.className).not.toContain('max-md:hidden');
    await userEvent.click(screen.getByRole('button', { name: '返回对话列表' }));
    expect(rail.className).not.toContain('max-md:hidden');
    expect(thread.className).toContain('max-md:hidden');
  });

  it('keeps only the title and the 新对话 action in the header', async () => {
    stubFetch({ list: { conversations: [] } });
    renderChat();
    expect(await screen.findByRole('button', { name: '新对话' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '问史库', level: 1 })).toBeInTheDocument();
    expect(screen.queryByText('对话数')).toBeNull();
    expect(screen.queryByText('消息数')).toBeNull();
  });

  it('sends a message from the input', async () => {
    stubFetch({
      list: { conversations: [{ thread_id: 'a', title: 'A', created_at: 't', last_active_at: 't' }] },
      messagesAfterSend: [{ role: 'user', content: '本月有哪些事件', timestamp: 'persisted-user-time' }],
    });
    renderChat();
    await screen.findByText('A');
    await userEvent.click(screen.getByText('A'));
    const input = screen.getByPlaceholderText('询问史库已记录的事实…');
    await userEvent.type(input, '本月有哪些事件{Enter}');
    expect(await screen.findByText('本月有哪些事件')).toBeInTheDocument();
  });

  it('uses the workbench structure and filters the conversation rail by title', async () => {
    stubFetch({
      list: {
        conversations: [
          { thread_id: 'a', title: '本月事件', created_at: 't', last_active_at: 't' },
          { thread_id: 'b', title: '人物关系', created_at: 't', last_active_at: 't' },
        ],
      },
    });
    renderChat();

    expect(await screen.findByText('本月事件')).toBeInTheDocument();
    expect(document.querySelector('[data-chronicle-chat-workbench]')).not.toBeNull();
    await userEvent.type(screen.getByPlaceholderText('搜索对话'), '人物');
    const rail = screen.getByRole('complementary', { name: '对话列表' });
    expect(within(rail).queryByText('本月事件')).toBeNull();
    expect(within(rail).getByText('人物关系')).toBeInTheDocument();
  });

  it('keeps persisted timestamps visible and does not show thread ids', async () => {
    stubFetch({
      list: {
        conversations: [
          {
            thread_id: 'thread-8f2c',
            title: '本月事件',
            created_at: '2026-08-23T14:00:00.000Z',
            last_active_at: '2026-08-23T14:36:00.000Z',
          },
        ],
      },
      messages: [{ role: 'assistant', content: '已记录', timestamp: '2026-08-23T14:35:00.000Z' }],
    });
    renderChat();

    expect(await screen.findByText('已记录')).toBeInTheDocument();
    expect(document.querySelector('[data-conversation-last-active]')).toHaveAttribute(
      'datetime',
      '2026-08-23T14:36:00.000Z',
    );
    expect(document.querySelector('[data-message-timestamp]')).toHaveAttribute('datetime', '2026-08-23T14:35:00.000Z');
    expect(screen.queryByText('thread-8f2c')).toBeNull();
    expect(document.querySelector('[data-chat-pending]')).toBeNull();
  });

  it('shows the pending reply row while the last stored message is the user question', async () => {
    stubFetch({
      list: { conversations: [{ thread_id: 'a', title: '北海道', created_at: 't', last_active_at: 't' }] },
      messages: [{ role: 'user', content: '去了哪些地方？', timestamp: '2026-09-15T06:32:00.000Z' }],
    });
    renderChat();

    expect(await screen.findByText('去了哪些地方？')).toBeInTheDocument();
    expect(screen.getByText('正在查阅史库')).toBeInTheDocument();
  });
});
