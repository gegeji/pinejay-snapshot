import type { IncomingMessage, ServerResponse } from 'http';

import { describe, expect, it, vi } from 'vitest';

import { handleConversationRoute, type ConversationDeps } from './conversation-routes.js';
import type { HistoryRow } from './history.js';
import type { RecordAuditEventInput } from '../../../shared/db/audit-events.js';

function fakeRes(): { res: ServerResponse; calls: { status?: number; body?: string; headers?: object } } {
  const calls: { status?: number; body?: string; headers?: object } = {};
  const res = {
    writeHead: (status: number, headers?: object) => {
      calls.status = status;
      calls.headers = headers;
      return res;
    },
    write: (chunk: string) => {
      calls.body = (calls.body ?? '') + chunk;
      return true;
    },
    end: (body?: string) => {
      if (body) calls.body = (calls.body ?? '') + body;
      return res;
    },
    on: vi.fn(),
  } as unknown as ServerResponse;
  return { res, calls };
}

function deps(over: Partial<ConversationDeps> = {}): ConversationDeps {
  return {
    listConversations: vi.fn(() => [{ thread_id: 'a', title: 'A', created_at: 't', last_active_at: 't' }]),
    createConversation: vi.fn(),
    touchConversation: vi.fn(),
    reconstructConversation: vi.fn((): HistoryRow[] => [{ role: 'user', content: 'hi', timestamp: 't' }]),
    submitWebMessage: vi.fn(async () => undefined),
    registerStream: vi.fn(),
    newThreadId: () => 'conv-new',
    now: () => '2026-05-30T10:00:00.000Z',
    ...over,
  };
}

describe('handleConversationRoute', () => {
  it('GET /api/chronicle/conversations lists conversations', async () => {
    const d = deps();
    const { res, calls } = fakeRes();
    const handled = await handleConversationRoute('GET', '/api/chronicle/conversations', {} as IncomingMessage, res, d);
    expect(handled).toBe(true);
    expect(calls.status).toBe(200);
    expect(JSON.parse(calls.body ?? '')).toEqual({
      conversations: [{ thread_id: 'a', title: 'A', created_at: 't', last_active_at: 't' }],
    });
  });

  it('POST /api/chronicle/conversations creates one and returns its thread_id', async () => {
    const d = deps();
    const audit: RecordAuditEventInput[] = [];
    const { res, calls } = fakeRes();
    await handleConversationRoute('POST', '/api/chronicle/conversations', bodyReq('{}'), res, d, {
      actorId: 'operator',
      recordAudit: (row) => audit.push(row),
    });
    expect(d.createConversation).toHaveBeenCalledWith(undefined, {
      threadId: 'conv-new',
      title: null,
      now: '2026-05-30T10:00:00.000Z',
    });
    expect(JSON.parse(calls.body ?? '')).toEqual({ threadId: 'conv-new' });
    expect(audit.map((row) => row.status)).toEqual(['requested', 'succeeded']);
    expect(audit[0]?.operationId).toBe(audit[1]?.operationId);
    expect(audit[1]).toMatchObject({
      actorId: 'operator',
      action: 'chronicle_web.conversation.create',
      targetId: 'conv-new',
    });
  });

  it('does not create a conversation if the requested audit append fails', async () => {
    const d = deps();
    const { res } = fakeRes();
    await expect(
      handleConversationRoute('POST', '/api/chronicle/conversations', bodyReq('{}'), res, d, {
        actorId: 'operator',
        recordAudit: () => {
          throw new Error('audit unavailable');
        },
      }),
    ).rejects.toThrow('audit unavailable');
    expect(d.createConversation).not.toHaveBeenCalled();
  });

  it('GET .../:id/messages returns reconstructed history', async () => {
    const d = deps();
    const { res, calls } = fakeRes();
    await handleConversationRoute('GET', '/api/chronicle/conversations/a/messages', {} as IncomingMessage, res, d);
    expect(d.reconstructConversation).toHaveBeenCalledWith('a');
    expect(JSON.parse(calls.body ?? '')).toEqual({ messages: [{ role: 'user', content: 'hi', timestamp: 't' }] });
  });

  it('answers 400 for a malformed percent-escape in the thread id instead of throwing', async () => {
    for (const bad of ['%E0%A4%A', '%GG', '%']) {
      const d = deps();
      const { res, calls } = fakeRes();
      await expect(
        handleConversationRoute('GET', `/api/chronicle/conversations/${bad}/messages`, {} as IncomingMessage, res, d),
      ).resolves.toBe(true);
      expect(calls.status).toBe(400);
      expect(d.reconstructConversation).not.toHaveBeenCalled();
    }
  });

  it('POST .../:id/messages submits to the web channel, touches recency+title, returns 202', async () => {
    const d = deps();
    const audit: RecordAuditEventInput[] = [];
    const { res, calls } = fakeRes();
    await handleConversationRoute(
      'POST',
      '/api/chronicle/conversations/a/messages',
      bodyReq('{"text":"本月事件分布如何"}'),
      res,
      d,
      { actorId: 'operator', recordAudit: (row) => audit.push(row) },
    );
    expect(d.submitWebMessage).toHaveBeenCalledWith('a', '本月事件分布如何');
    expect(d.touchConversation).toHaveBeenCalledWith(undefined, {
      threadId: 'a',
      now: '2026-05-30T10:00:00.000Z',
      titleIfEmpty: '本月事件分布如何',
    });
    expect(calls.status).toBe(202);
    expect(audit.map((row) => row.status)).toEqual(['requested', 'succeeded']);
    expect(audit[1]?.summary).not.toContain('本月事件分布如何');
    expect(audit[1]?.metadata).toEqual({ content_redacted: true, character_count: 8 });
  });

  it('POST .../:id/messages with empty text returns 400 and does not submit', async () => {
    const d = deps();
    const { res, calls } = fakeRes();
    await handleConversationRoute('POST', '/api/chronicle/conversations/a/messages', bodyReq('{"text":"   "}'), res, d);
    expect(calls.status).toBe(400);
    expect(d.submitWebMessage).not.toHaveBeenCalled();
  });

  it('POST .../:id/messages returns 503 when the web channel is not ready', async () => {
    const d = deps({
      submitWebMessage: vi.fn(async () => {
        throw new Error('web channel not ready');
      }),
    });
    const { res, calls } = fakeRes();
    await handleConversationRoute('POST', '/api/chronicle/conversations/a/messages', bodyReq('{"text":"hi"}'), res, d);
    expect(calls.status).toBe(503);
    expect(JSON.parse(calls.body!)).toMatchObject({
      ok: false,
      error: 'web channel not ready',
      errorCode: 'chronicle_chat_unavailable',
      errorMessage: { key: 'productError.chronicleChatUnavailable', params: {} },
    });
    expect(d.touchConversation).not.toHaveBeenCalled();
  });

  it('GET .../:id/stream registers an SSE connection and writes the SSE preamble', async () => {
    const d = deps();
    const { res, calls } = fakeRes();
    await handleConversationRoute('GET', '/api/chronicle/conversations/a/stream', {} as IncomingMessage, res, d);
    expect(d.registerStream).toHaveBeenCalledWith('a', res);
    expect(calls.status).toBe(200);
    expect((calls.headers as Record<string, string>)['content-type']).toBe('text/event-stream');
  });

  it('returns false for non-conversation paths', async () => {
    const d = deps();
    const { res } = fakeRes();
    expect(await handleConversationRoute('GET', '/api/chronicle/events', {} as IncomingMessage, res, d)).toBe(false);
  });
});

function bodyReq(json: string): IncomingMessage {
  const req = {
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(json));
      if (event === 'end') cb();
      return req;
    },
  } as unknown as IncomingMessage;
  return req;
}
