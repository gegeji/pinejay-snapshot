import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChronicleVoicePage from './ChronicleVoicePage';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/m/chronicle/voice']}>
      <ChronicleVoicePage />
    </MemoryRouter>,
  );
}

describe('ChronicleVoicePage', () => {
  it('renders active call transcript with inline lookup trace line and voice controls', async () => {
    const activeSession = {
      id: 'voice-1',
      title: '上午聊起示例小禾近况',
      status: 'active',
      started_at: '2026-12-02T13:10:00.000Z',
      ended_at: null,
      duration_sec: 258,
      tool_call_count: 1,
      transcript: [
        { id: 'u1', role: 'user', text: '刚从木工课回来，示例小禾也在。', at: '2026-12-02T13:10:10.000Z' },
        {
          id: 'l1',
          role: 'lookup',
          text: '查了档案：示例小禾',
          at: '2026-12-02T13:10:11.000Z',
          tool: 'get_entity_brief',
        },
        { id: 'a1', role: 'assistant', text: '档案里记着她今年五月开始学木工。', at: '2026-12-02T13:10:15.000Z' },
      ],
      looked_up_cards: [{ id: 2, type: 'person', canonicalName: '示例小禾' }],
      draft_date: null,
      draft_title: null,
      draft_text: null,
      committed_document_key: null,
      committed_at: null,
      error_message: null,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/chronicle/voice/sessions')) {
        return new Response(
          JSON.stringify({
            ok: true,
            enabled: true,
            configured: true,
            maxToolCalls: 20,
            maxDurationSec: 1800,
            sessions: [activeSession],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, session: activeSession, maxToolCalls: 20 }), { status: 200 });
    }) as typeof fetch;

    renderPage();

    expect(await screen.findByText('查了档案：示例小禾')).toBeTruthy();
    expect(screen.getByText('只读查阅')).toBeTruthy();
    expect(screen.getByRole('button', { name: '结束通话并拟稿' })).toBeTruthy();

    const heading = screen.getByRole('heading', { name: '语音通话' });
    expect(heading.parentElement?.parentElement?.className).toContain('max-md:flex-col');
    expect(screen.getByRole('button', { name: 'GPT Realtime' }).className).toContain('whitespace-nowrap');
  });

  it('renders post-call draft review and commits on explicit owner confirmation', async () => {
    const draftSession = {
      id: 'voice-2',
      title: '逛完手作市集回来',
      status: 'draft_ready',
      started_at: '2026-12-01T14:10:00.000Z',
      ended_at: '2026-12-01T14:16:42.000Z',
      duration_sec: 402,
      tool_call_count: 2,
      transcript: [{ id: 'u1', role: 'user', text: '跟示例小禾去逛了手作市集。', at: '2026-12-01T14:10:20.000Z' }],
      looked_up_cards: [{ id: 2, type: 'person', canonicalName: '示例小禾' }],
      draft_date: '2026-12-01',
      draft_title: '逛完手作市集回来',
      draft_text: '跟示例小禾一起去甲岭街道逛手作市集，买了两把小刨子。',
      committed_document_key: null,
      committed_at: null,
      error_message: null,
    };

    const committedSession = {
      ...draftSession,
      status: 'committed',
      committed_document_key: 'voice:voice-2',
      committed_at: '2026-12-02T14:20:00.000Z',
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/chronicle/voice/sessions') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            ok: true,
            enabled: true,
            configured: true,
            maxToolCalls: 20,
            maxDurationSec: 1800,
            sessions: [draftSession],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/draft/commit')) {
        return new Response(JSON.stringify({ ok: true, session: committedSession }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, session: draftSession, maxToolCalls: 20 }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const user = userEvent.setup();
    renderPage();

    const commitBtn = await screen.findByRole('button', { name: '确认入库' });
    expect(screen.getByText('草稿由本次通话整理，确认入库前不会写入史库。')).toBeTruthy();
    await user.click(commitBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/chronicle/voice/sessions/voice-2/draft/commit',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(await screen.findByText('这篇通话草稿已写入史库。')).toBeTruthy();
  });

  function sessionsResponse(sessions: unknown[]) {
    return new Response(
      JSON.stringify({ ok: true, enabled: true, configured: true, maxToolCalls: null, maxDurationSec: 1800, sessions }),
      { status: 200 },
    );
  }

  const committedCall = {
    id: 'voice-3',
    title: '周六在姑姑家',
    status: 'committed',
    mode: 'gpt-live',
    model: 'gpt-live-1.1 + gpt-6.2-sol',
    started_at: '2026-12-03T13:12:26.997Z',
    ended_at: '2026-12-03T13:17:03.000Z',
    duration_sec: 276,
    tool_call_count: 0,
    transcript: [
      { id: 'u1', role: 'user', text: '周六去了姑姑家，她做了酸菜鱼。', at: '2026-12-03T13:12:40.000Z' },
      { id: 'a1', role: 'assistant', text: '还有谁在？', at: '2026-12-03T13:12:45.000Z' },
    ],
    looked_up_cards: [],
    draft_date: '2026-12-03',
    draft_title: '周六在姑姑家',
    draft_text: '周六去了姑姑家。',
    committed_document_key: 'voice:voice-3',
    committed_at: '2026-12-03T13:20:00.000Z',
    error_message: null,
  };

  it('shows the call with the shared chat turns and lets a committed call be redrafted', async () => {
    const redrafted = {
      ...committedCall,
      status: 'draft_ready',
      draft_text: '周六去了姑姑家，她做了酸菜鱼，表姐带着孩子也来了。',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/chronicle/voice/sessions') && (!init?.method || init.method === 'GET')) {
        return sessionsResponse([committedCall]);
      }
      if (url.endsWith('/draft/regenerate')) {
        return new Response(JSON.stringify({ ok: true, session: redrafted }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, session: committedCall }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const user = userEvent.setup();
    renderPage();

    const regenerate = await screen.findByRole('button', { name: '重新生成' });
    expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
    expect(screen.queryByRole('button', { name: '放弃草稿' })).toBeNull();

    await user.click(screen.getByRole('tab', { name: /通话转写/ }));
    const turns = document.querySelectorAll('[data-chat-turn]');
    expect(Array.from(turns).map((t) => t.getAttribute('data-chat-turn'))).toEqual(['user', 'assistant']);
    expect(turns[0].lastElementChild?.className).toContain('rounded-[12px]');

    await user.click(screen.getByRole('tab', { name: /草稿审阅/ }));
    await user.click(regenerate);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/chronicle/voice/sessions/voice-3/draft/regenerate',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(await screen.findByRole('button', { name: '确认入库' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '放弃草稿' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeTruthy();
  });

  it('explains in Chinese and links to paste submit when the new version needs classifying', async () => {
    const pending = { ...committedCall, status: 'draft_ready', draft_text: '周六去了姑姑家，表姐也来了。' };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/chronicle/voice/sessions') && (!init?.method || init.method === 'GET')) {
        return sessionsResponse([pending]);
      }
      if (url.endsWith('/draft/commit')) {
        return new Response(
          JSON.stringify({ ok: false, code: 'NEEDS_CLASSIFICATION', error: 'commit it from the drafts page' }),
          { status: 409 },
        );
      }
      return new Response(JSON.stringify({ ok: true, session: pending }), { status: 200 });
    }) as typeof fetch;
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: '确认入库' }));
    expect(await screen.findByText('有改动涉及已抽取的陈述，需逐段选分类后入库。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '粘贴提交' }).getAttribute('href')).toBe('/m/chronicle/drafts/paste');
    expect(screen.queryByText('commit it from the drafts page')).toBeNull();
    expect(screen.getByRole('button', { name: '确认入库' })).toBeTruthy();
  });
});
