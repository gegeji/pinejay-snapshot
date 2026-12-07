import { createTelegramAdapter } from '@chat-adapter/telegram';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { deliverWithLinkPreviews } from '../../shared/channels/link-previews.js';
import { soulDeliveryPolicy } from '../../extensions/soul/delivery-policy.js';
import type { DeliveryPolicySession } from '../../shared/contracts/delivery-policy.js';
import { admitDeliveryMessage, deliverThroughConfiguredAdapter } from '../delivery/delivery-policy-runtime.js';
import { getDeliveryAdapter, setDeliveryAdapter } from '../delivery/delivery-adapter.js';
import { applyLinkPreviewChoiceToAdapter, withLinkPreviewChoice } from './telegram-link-preview.js';

const OFF = { link_preview_options: { is_disabled: true } };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Telegram link preview choice', () => {
  it('switches previews off only for text sends inside a delivery that asked for it', async () => {
    const payload = { chat_id: '1', text: 'see https://example.test/?q=1' };
    expect(withLinkPreviewChoice('sendMessage', payload)).toBe(payload);
    await deliverWithLinkPreviews(true, async () => {
      for (const method of ['sendMessage', 'sendRichMessage', 'editMessageText']) {
        expect(withLinkPreviewChoice(method, payload)).toEqual({ ...payload, ...OFF });
      }
      expect(withLinkPreviewChoice('sendPhoto', payload)).toBe(payload);
      const form = new FormData();
      expect(withLinkPreviewChoice('sendMessage', form)).toBe(form);
    });
    await deliverWithLinkPreviews(false, async () => {
      expect(withLinkPreviewChoice('sendMessage', payload)).toBe(payload);
    });
  });

  it("reaches the chat SDK adapter's own Bot API calls", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 1 } } }));
      }),
    );
    const adapter = createTelegramAdapter({ botToken: '123:test', mode: 'polling' });
    expect(applyLinkPreviewChoiceToAdapter(adapter)).toBe(true);
    const call = (
      adapter as unknown as { telegramFetch: (m: string, p: unknown) => Promise<unknown> }
    ).telegramFetch.bind(adapter);
    await deliverWithLinkPreviews(true, () => call('sendMessage', { chat_id: 1, text: 'a' }));
    await call('sendMessage', { chat_id: 1, text: 'b' });
    expect(bodies).toEqual([
      { chat_id: 1, text: 'a', ...OFF },
      { chat_id: 1, text: 'b' },
    ]);
  });
});

describe("Soul's messages", () => {
  const session = (agentGroupId: string) => ({ agent_group_id: agentGroupId }) as DeliveryPolicySession;
  const message = {
    id: 'm1',
    kind: 'chat',
    platform_id: 'p',
    channel_type: 'telegram',
    thread_id: null,
    in_reply_to: null,
  };

  it('are marked for no link previews, and no other group is', async () => {
    const soul = await soulDeliveryPolicy.afterContentParsed({
      message: { ...message, content: { text: 'hi' } },
      session: session('soul_agent'),
      state: undefined,
    });
    expect(soul.message.content).toEqual({ text: 'hi', link_preview: false });
    const other = await soulDeliveryPolicy.afterContentParsed({
      message: { ...message, content: { text: 'hi' } },
      session: session('qa_agent'),
      state: undefined,
    });
    expect(other.message.content).toEqual({ text: 'hi' });
  });

  it('keep the mark on every part the Host sends for the message', async () => {
    const previous = getDeliveryAdapter();
    const sent: unknown[] = [];
    setDeliveryAdapter({
      deliver: async (_type: string, _platform: string, _thread: string | null, _kind: string, content: string) => {
        sent.push(JSON.parse(content));
        return `id-${sent.length}`;
      },
      setTyping: async () => undefined,
    } as never);
    try {
      const ledger = {
        begin: async () => 'effect',
        fail: async () => undefined,
        complete: async () => undefined,
        finish: async () => undefined,
      };
      const admission = admitDeliveryMessage({ completedParts: new Map(), ledger })!;
      admission.linkPreviewsOff = true;
      await deliverThroughConfiguredAdapter(admission, 'telegram', 'p', null, 'chat', JSON.stringify({ text: 'one' }));
      await deliverThroughConfiguredAdapter(admission, 'telegram', 'p', null, 'chat', JSON.stringify({ text: 'two' }));
      expect(sent).toEqual([
        { text: 'one', link_preview: false },
        { text: 'two', link_preview: false },
      ]);
    } finally {
      setDeliveryAdapter(previous);
    }
  });
});
