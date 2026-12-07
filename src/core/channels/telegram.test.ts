import { QUESTION_CARD_TYPE } from '../../shared/channels/ask-question.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const telegramSdkMocks = vi.hoisted(() => ({ failPostMessageCall: null as number | null, failureConsumed: false }));

vi.mock('@chat-adapter/telegram', () => ({
  createTelegramAdapter: vi.fn(() => {
    const postMessageCalls: Array<{ tid: string; message: Record<string, unknown> }> = [];
    return {
      name: 'telegram',
      __postMessageCalls: postMessageCalls,
      postMessage: async (tid: string, message: Record<string, unknown>) => {
        postMessageCalls.push({ tid, message });
        if (telegramSdkMocks.failPostMessageCall === postMessageCalls.length && !telegramSdkMocks.failureConsumed) {
          telegramSdkMocks.failureConsumed = true;
          throw new Error('simulated Telegram legacy chunk failure');
        }
        return { id: `${tid}:${postMessageCalls.length}` };
      },
    };
  }),
}));

vi.mock('./telegram-progress.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./telegram-progress.js')>();
  return {
    ...actual,
    createTelegramProgress: (options: Parameters<typeof actual.createTelegramProgress>[0]) => ({
      ...actual.createTelegramProgress(options),
      cleanupLeftovers: () => new Promise<void>(() => {}),
    }),
  };
});

const capturedRegistrations = vi.hoisted(() => ({}) as Record<string, { factory: () => Promise<unknown> }>);
vi.mock('../../shared/channels/channel-registry.js', () => ({
  registerChannelAdapter: (name: string, reg: { factory: () => Promise<unknown> }) => {
    capturedRegistrations[name] = reg;
  },
}));

const telegramEnv = vi.hoisted(() => ({ richText: '0' }));
vi.mock('../../shared/env.js', () => ({
  readEnvFile: () => ({ TELEGRAM_BOT_TOKEN: 'test-token', NANOCLAW_TELEGRAM_RICH_TEXT: telegramEnv.richText }),
}));

import { createTelegramAdapter } from '@chat-adapter/telegram';

import { log } from '../../shared/log.js';
import { noticeContentWithExpandableQuote } from '../../shared/notifications/plain-notice.js';

import { closeDb } from '../../shared/db/connection.js';
import { upsertTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { sendTextWithVoice } from './telegram-media.js';
import { type PlatformCallPart, type PlatformCallReceiptController } from '../../shared/channels/adapter.js';
import {
  DeadTargetDeliveryError,
  PermanentDeliveryError,
  RetryAfterDeliveryError,
} from '../delivery/delivery-errors.js';
import {
  classifyTelegramDeliveryError,
  coerceTelegramCallback,
  decodeTelegramMessageId,
  decodeTelegramThreadId,
  editTelegramReadingMessage,
  editTelegramRichMessage,
  createPairingInterceptor,
  extractReplyContext,
  extractTopicContext,
  fetchBotUsername,
  richTextCandidate,
  telegramDirectSend,
  routeTelegramExplicitBlocksOrLegacy,
  routeTelegramRichEditOrLegacy,
  routeTelegramRichOrLegacy,
  withPlainRichBlocks,
  selectTelegramOutboundPath,
  sendTelegramMessageWithKeyboard,
  sendTelegramReadingMessage,
  sendTelegramRichMessage,
  telegramCommandContext,
  telegramReadingText,
} from './telegram.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  telegramEnv.richText = '0';
  telegramSdkMocks.failPostMessageCall = null;
  telegramSdkMocks.failureConsumed = false;
});

describe('raw message fields of another type', () => {
  it('reads them as absent and keeps the readable ones', () => {
    expect(
      extractReplyContext({
        chat: { id: -100 },
        reply_to_message: {
          message_id: 7,
          text: 42,
          caption: 'Photo note',
          from: { first_name: ['A'], username: 'ann' },
        },
      }),
    ).toEqual({ id: '-100:7', text: 'Photo note', sender: 'ann' });
    expect(
      telegramCommandContext({ chat: { id: -100 }, message_thread_id: '9', date: 'today', text: '/clear' }),
    ).toMatchObject({
      channelId: 'telegram:-100',
      threadId: 'telegram:-100',
      sourceText: '/clear',
    });
    expect(telegramCommandContext('not a message')).toBeNull();
    expect(extractTopicContext(['not', 'a', 'message'])).toBeNull();
  });
});

describe('extractTopicContext', () => {
  it('reads the title from a forum_topic_created service message', () => {
    expect(extractTopicContext({ forum_topic_created: { name: '读书会·设计心理学' } })).toBe('读书会·设计心理学');
  });

  it('reads the renamed title from forum_topic_edited (rename tracking)', () => {
    expect(extractTopicContext({ forum_topic_edited: { name: '新名字' } })).toBe('新名字');
  });

  it('back-fills from reply_to_message.forum_topic_created', () => {
    expect(extractTopicContext({ reply_to_message: { forum_topic_created: { name: 'Feed 推送' } } })).toBe('Feed 推送');
  });

  it('returns null for an ordinary topic message (only message_thread_id, no name)', () => {
    expect(extractTopicContext({ message_thread_id: 9, text: 'hi' })).toBeNull();
    expect(extractTopicContext({ forum_topic_created: { name: '   ' } })).toBeNull();
  });
});

describe('extractTopicContext — reply_to_message backfill vs. an already-captured title', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  it('does not resurrect the original creation name once telegram-topic-tap.ts has captured a title for this thread', () => {
    upsertTopicTitle('telegram:-100:9', '设计心理学');

    const raw = {
      chat: { id: -100 },
      message_thread_id: 9,
      reply_to_message: { forum_topic_created: { name: '读书会' } },
    };
    expect(extractTopicContext(raw)).toBeNull();
  });

  it('still backfills the creation name for a topic the tap never captured (pre-existing topic)', () => {
    const raw = {
      chat: { id: -100 },
      message_thread_id: 9,
      reply_to_message: { forum_topic_created: { name: 'Feed 推送' } },
    };
    expect(extractTopicContext(raw)).toBe('Feed 推送');
  });
});

describe('telegramCommandContext', () => {
  it('encodes a forum-topic thread id so /clear routes to the topic session', () => {
    const ctx = telegramCommandContext({
      chat: { id: -1000000000001 },
      message_thread_id: 9,
      message_id: 3377,
      date: 1782370549,
    });
    expect(ctx).toEqual({
      channelId: 'telegram:-1000000000001',
      threadId: 'telegram:-1000000000001:9',
      messageId: '-1000000000001:3377',
      dateSent: new Date(1782370549 * 1000),
    });
  });

  it('omits the topic segment when the message is not in a forum topic', () => {
    const ctx = telegramCommandContext({ chat: { id: 42 }, message_id: 7, date: 1782370549 });
    expect(ctx?.threadId).toBe('telegram:42');
    expect(ctx?.channelId).toBe('telegram:42');
  });

  it('returns null when there is no chat id to route on', () => {
    expect(telegramCommandContext({})).toBeNull();
    expect(telegramCommandContext(undefined)).toBeNull();
  });
});

describe('extractReplyContext', () => {
  it('preserves Telegram reply message identity', () => {
    const reply = extractReplyContext({
      chat: { id: -1000000000001 },
      reply_to_message: {
        message_id: 97,
        text: '今天乔治城的骑楼和多族群街区记录已补入档案。',
        from: { first_name: 'Claw', is_bot: true },
      },
    });

    expect(reply).toEqual({
      id: '-1000000000001:97',
      text: '今天乔治城的骑楼和多族群街区记录已补入档案。',
      sender: 'Claw',
    });
  });

  it('projects reply id, text, and first-name sender', () => {
    const reply = extractReplyContext({
      chat: { id: -100 },
      reply_to_message: {
        message_id: 42,
        text: 'quoted',
        from: { first_name: 'Alice' },
      },
    });

    expect(reply).toEqual({ id: '-100:42', text: 'quoted', sender: 'Alice' });
  });

  it('falls back to caption and username', () => {
    const reply = extractReplyContext({
      chat: { id: -100 },
      reply_to_message: {
        message_id: 43,
        caption: 'photo caption',
        from: { username: 'alice_user' },
      },
    });

    expect(reply).toEqual({ id: '-100:43', text: 'photo caption', sender: 'alice_user' });
  });

  it('falls back to caption and sender chat title', () => {
    const reply = extractReplyContext({
      reply_to_message: {
        message_id: 42,
        chat: { id: -1001 },
        caption: 'photo caption',
        sender_chat: { title: 'Channel Name' },
      },
    });

    expect(reply).toEqual({
      id: '-1001:42',
      text: 'photo caption',
      sender: 'Channel Name',
    });
  });

  it('uses reply chat id before parent chat id', () => {
    const reply = extractReplyContext({
      chat: { id: -100 },
      reply_to_message: {
        chat: { id: -200 },
        message_id: 44,
        text: 'forwarded quote',
        from: { first_name: 'Bob' },
      },
    });

    expect(reply).toMatchObject({ id: '-200:44' });
  });

  it('returns null when there is no reply', () => {
    expect(extractReplyContext({ chat: { id: -100 }, text: 'plain message' })).toBeNull();
  });

  describe('selected quote', () => {
    const replied = { message_id: 50, text: '整条讲解的全文', from: { first_name: 'Tutor' } };

    it('hands over the part selected from a rich message', () => {
      const reply = extractReplyContext({
        chat: { id: -100 },
        reply_to_message: replied,
        quote: {
          text: '',
          position: 0,
          rich_texts: [['价格越高，', { type: 'bold', text: '收益率就越低' }], '第二段'],
        },
      });
      expect(reply?.text).toBe('引用了这条消息里的一段：\n「价格越高，收益率就越低\n第二段」');
      expect(reply?.id).toBe('-100:50');
    });

    it('hands over a manually selected plain quote', () => {
      const reply = extractReplyContext({
        chat: { id: -100 },
        reply_to_message: replied,
        quote: { text: '选中的一句', position: 3, is_manual: true },
      });
      expect(reply?.text).toBe('引用了这条消息里的一段：\n「选中的一句」');
    });

    it('keeps the whole replied message when no selection can be read', () => {
      for (const quote of [
        { text: '', position: 0, rich_texts: [] },
        { text: '服务器自动加的引用', position: 0 },
        { position: 0, rich_texts: [{ type: 'mathematical_expression' }] },
      ]) {
        expect(extractReplyContext({ chat: { id: -100 }, reply_to_message: replied, quote })?.text).toBe(
          '整条讲解的全文',
        );
      }
    });
  });
});

describe('decodeTelegramThreadId', () => {
  it('decodes a channel-level thread (telegram:<chatId>)', () => {
    expect(decodeTelegramThreadId('telegram:-1000000000001')).toEqual({
      chatId: '-1000000000001',
      messageThreadId: undefined,
    });
  });

  it('decodes a supergroup topic thread (telegram:<chatId>:<topicId>)', () => {
    expect(decodeTelegramThreadId('telegram:-1000000000001:337')).toEqual({
      chatId: '-1000000000001',
      messageThreadId: 337,
    });
  });

  it('throws on a malformed thread id', () => {
    expect(() => decodeTelegramThreadId('telegram')).toThrow(/unexpected telegram thread id shape/);
  });
});

describe('sendTextWithVoice (unified media sender)', () => {
  it('sends an Ogg Opus voice payload through Telegram Bot API', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      expect(form.get('chat_id')).toBe('-1001');
      expect(form.get('message_thread_id')).toBe('33');
      expect(form.get('caption')).toBe('hello');
      const voice = form.get('voice') as File;
      expect(voice.name).toBe('reply.ogg');
      expect(voice.type).toBe('audio/ogg');
      return new Response(JSON.stringify({ ok: true, result: { chat: { id: -1001 }, message_id: 44 } }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      sendTextWithVoice('token', {
        chat_id: '-1001',
        message_thread_id: 33,
        data: Buffer.from('ogg'),
        filename: 'reply.ogg',
        mimeType: 'audio/ogg',
        caption: 'hello',
      }),
    ).resolves.toEqual({ id: '-1001:44' });

    expect(fetchMock).toHaveBeenCalledWith('https://api.telegram.org/bottoken/sendVoice', {
      method: 'POST',
      body: expect.any(FormData),
    });
  });

  it('throws DeadTargetDeliveryError on a 403 "bot was blocked" rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
            {
              status: 403,
            },
          ),
      ),
    );

    const promise = sendTextWithVoice('token', {
      chat_id: '-1001',
      data: Buffer.from('ogg'),
      filename: 'reply.ogg',
      mimeType: 'audio/ogg',
    });
    await expect(promise).rejects.toBeInstanceOf(DeadTargetDeliveryError);
    await expect(promise).rejects.toThrow(/sendVoice failed: 403/);
  });

  it('ends the delivery (not as a dead target) when Telegram refuses the voice note', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: voice_note invalid' }), {
            status: 400,
          }),
      ),
    );

    const promise = sendTextWithVoice('token', {
      chat_id: '-1001',
      data: Buffer.from('ogg'),
      filename: 'reply.ogg',
      mimeType: 'audio/ogg',
    });
    await expect(promise).rejects.not.toBeInstanceOf(DeadTargetDeliveryError);
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(promise).rejects.toThrow(/sendVoice failed: 400/);
  });
});

describe('classifyTelegramDeliveryError', () => {
  it('classifies 403 "bot was blocked" as dead', () => {
    expect(classifyTelegramDeliveryError(403, 'Forbidden: bot was blocked by the user')).toBe(true);
  });

  it('classifies 403 "bot was kicked" as dead (group/supergroup)', () => {
    expect(classifyTelegramDeliveryError(403, 'Forbidden: bot was kicked from the supergroup chat')).toBe(true);
  });

  it('classifies 400 "chat not found" as dead', () => {
    expect(classifyTelegramDeliveryError(400, 'Bad Request: chat not found')).toBe(true);
  });

  it('matches case-insensitively and as a substring of a larger raw body', () => {
    expect(
      classifyTelegramDeliveryError(
        403,
        '{"ok":false,"error_code":403,"description":"forbidden: BOT WAS BLOCKED by the user"}',
      ),
    ).toBe(true);
  });

  it('does NOT classify an ordinary 400 (malformed markdown) as dead', () => {
    expect(classifyTelegramDeliveryError(400, "Bad Request: can't parse entities")).toBe(false);
  });

  it('does NOT classify 429 flood control as dead', () => {
    expect(classifyTelegramDeliveryError(429, 'Too Many Requests: retry after 5')).toBe(false);
  });

  it('does NOT classify a matching phrase under the wrong status code', () => {
    expect(classifyTelegramDeliveryError(400, 'Forbidden: bot was blocked by the user')).toBe(false);
    expect(classifyTelegramDeliveryError(403, 'Bad Request: chat not found')).toBe(false);
  });

  it('returns false for undefined/empty text', () => {
    expect(classifyTelegramDeliveryError(403, undefined)).toBe(false);
    expect(classifyTelegramDeliveryError(403, '')).toBe(false);
  });
});

const RICH_SAMPLE = [
  '# Title',
  '**bold** _italic_ ~~strike~~ ==marked== ||spoiler||',
  '- [ ] todo',
  '- [x] done',
  '> quoted',
  '| a | b |',
  '|:--|--:|',
  '| 1 | 2 |',
  'ref[^n]',
  '[^n]: note',
  '$E = mc^2$',
  '![](https://telegram.org/img.jpg "cap")',
  '<details><summary>more</summary>hi</details>',
].join('\n');

describe('richTextCandidate', () => {
  it('leaves question cards to the bridge, which renders them', () => {
    expect(
      richTextCandidate({
        kind: 'chat',
        content: { type: QUESTION_CARD_TYPE, questionId: 'q1', title: 'Pick', question: 'Pick one', options: [] },
      }),
    ).toBeNull();
  });

  it('returns plain chat text', () => {
    expect(richTextCandidate({ kind: 'chat', content: { text: 'hello' } })).toBe('hello');
  });

  it('prefers the markdown field over text', () => {
    expect(richTextCandidate({ kind: 'chat', content: { markdown: 'md', text: 'txt' } })).toBe('md');
  });

  it('returns GFM/media markdown verbatim (no sanitize — locks Scope B)', () => {
    expect(richTextCandidate({ kind: 'chat', content: { text: RICH_SAMPLE } })).toBe(RICH_SAMPLE);
  });

  it('rejects non-chat kinds', () => {
    expect(richTextCandidate({ kind: 'telegram_voice', content: { text: 'x' } })).toBeNull();
    expect(richTextCandidate({ kind: 'widget_attachment', content: { text: 'x' } })).toBeNull();
  });

  it('rejects messages carrying file uploads', () => {
    expect(richTextCandidate({ kind: 'chat', content: { text: 'x' }, files: [{}] })).toBeNull();
  });

  it('rejects edit/reaction operations and ask_question cards but accepts inline keyboards', () => {
    expect(richTextCandidate({ kind: 'chat', content: { operation: 'edit', messageId: '1', text: 'x' } })).toBeNull();
    expect(
      richTextCandidate({ kind: 'chat', content: { operation: 'reaction', messageId: '1', emoji: '👍' } }),
    ).toBeNull();
    expect(richTextCandidate({ kind: 'chat', content: { text: 'x', inline_keyboard: [[]] } })).toBe('x');
    expect(richTextCandidate({ kind: 'chat', content: { type: 'ask_question', text: 'x' } })).toBeNull();
  });

  it('rejects empty / whitespace-only / missing text', () => {
    expect(richTextCandidate({ kind: 'chat', content: { text: '' } })).toBeNull();
    expect(richTextCandidate({ kind: 'chat', content: { text: '   \n ' } })).toBeNull();
    expect(richTextCandidate({ kind: 'chat', content: {} })).toBeNull();
    expect(richTextCandidate({ kind: 'chat' })).toBeNull();
  });
});

describe('sendTelegramRichMessage', () => {
  it('POSTs rich_message.markdown to /sendRichMessage and returns chatId:messageId', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      expect(body.chat_id).toBe('-1000000000001');
      expect(body.message_thread_id).toBe(9);
      expect(body.rich_message).toEqual({ markdown: RICH_SAMPLE });
      expect(body.parse_mode).toBeUndefined();
      return new Response(JSON.stringify({ ok: true, result: { chat: { id: -1000000000001 }, message_id: 55 } }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      sendTelegramRichMessage('token', {
        chat_id: '-1000000000001',
        message_thread_id: 9,
        markdown: RICH_SAMPLE,
      }),
    ).resolves.toEqual({ ok: true, id: '-1000000000001:55' });

    expect(fetchMock).toHaveBeenCalledWith('https://api.telegram.org/bottoken/sendRichMessage', expect.any(Object));
  });

  it('omits message_thread_id when undefined', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      expect('message_thread_id' in body && body.message_thread_id !== undefined).toBe(false);
      return new Response(JSON.stringify({ ok: true, result: { chat: { id: -1 }, message_id: 1 } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'hi' })).resolves.toEqual({
      ok: true,
      id: '-1:1',
    });
  });

  it('supports HTML and explicit blocks as mutually exclusive InputRichMessage shapes', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(init?.body as string));
        return new Response(JSON.stringify({ ok: true, result: { chat: { id: -1 }, message_id: bodies.length } }), {
          status: 200,
        });
      }),
    );
    await sendTelegramRichMessage('token', { chat_id: '-1', html: '<b>x</b>' });
    await sendTelegramRichMessage('token', { chat_id: '-1', blocks: [{ type: 'paragraph', text: { text: 'x' } }] });
    expect(bodies).toMatchObject([
      { rich_message: { html: '<b>x</b>' } },
      { rich_message: { blocks: [{ type: 'paragraph' }] } },
    ]);
  });

  it('returns {ok:false} with the description on an atomic 400 rejection (signals legacy fallback)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse rich message" }),
            {
              status: 400,
            },
          ),
      ),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: '**x' })).resolves.toEqual({
      ok: false,
      reason: "Bad Request: can't parse rich message",
    });
  });

  it('returns {ok:false, dead:true} on a 403 "bot was blocked" atomic rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
            {
              status: 403,
            },
          ),
      ),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).resolves.toEqual({
      ok: false,
      reason: 'Forbidden: bot was blocked by the user',
      dead: true,
    });
  });

  it('THROWS on transient 429 (flood) and 5xx so delivery.ts retry owns it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Too Many Requests', { status: 429 })),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).rejects.toThrow(/transient 429/);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Internal Error', { status: 503 })),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).rejects.toThrow(/transient 503/);
  });

  it('carries Telegram parameters.retry_after to delivery retry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 120 } }), {
            status: 429,
          }),
      ),
    );

    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).rejects.toMatchObject({
      name: 'RetryAfterDeliveryError',
      retryAfterMs: 120_000,
    } satisfies Partial<RetryAfterDeliveryError>);
  });

  it('caps an oversized Telegram retry_after and ignores invalid values', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1e9 } }), {
            status: 429,
          }),
      ),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).rejects.toMatchObject({
      retryAfterMs: 24 * 60 * 60 * 1000,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: -1 } }), {
            status: 429,
          }),
      ),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).rejects.toMatchObject({
      retryAfterMs: null,
    });
  });
});

describe('sendTelegramMessageWithKeyboard', () => {
  it('carries Telegram retry_after through the direct keyboard path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 75 } }), {
            status: 429,
          }),
      ),
    );
    await expect(
      sendTelegramMessageWithKeyboard('token', {
        chat_id: '-100',
        text: 'digest',
        reply_markup: { inline_keyboard: [] },
      }),
    ).rejects.toMatchObject({
      name: 'RetryAfterDeliveryError',
      retryAfterMs: 75_000,
    } satisfies Partial<RetryAfterDeliveryError>);
  });
});

describe('routeTelegramRichOrLegacy', () => {
  const baseMsg = { kind: 'chat', content: { text: 'hello' } };

  describe('collapsible blocks', () => {
    const foldedMsg = {
      kind: 'chat',
      content: { text: '<details><summary>算一遍</summary>\n\n30 / 1000\n\n</details>' },
    };
    const route = (richSend: ReturnType<typeof vi.fn>, legacyDeliver: () => Promise<string | undefined>) =>
      routeTelegramRichOrLegacy({
        message: foldedMsg,
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend: richSend as never,
        legacyDeliver,
      });

    it('sends the block as written first', async () => {
      const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:1' }));
      await route(
        richSend,
        vi.fn(async () => 'legacy'),
      );
      expect(richSend).toHaveBeenCalledOnce();
      expect(richSend).toHaveBeenCalledWith(
        expect.objectContaining({ markdown: expect.stringContaining('<details>') }),
      );
    });

    it('retries as rich Markdown without the block when Telegram refuses it', async () => {
      const richSend = vi
        .fn()
        .mockResolvedValueOnce({ ok: false as const, reason: 'RICH_MESSAGE_DETAILS_INVALID' })
        .mockResolvedValueOnce({ ok: true as const, id: '-100:2' });
      const legacyDeliver = vi.fn(async () => 'legacy');
      expect(await route(richSend, legacyDeliver)).toBe('-100:2');
      expect(richSend.mock.calls[1]![0]).toMatchObject({ markdown: '**算一遍**\n\n30 / 1000' });
      expect(legacyDeliver).not.toHaveBeenCalled();
    });
  });

  describe('compact tables', () => {
    const table = '| A | B |\n|---|---|\n| 1 | 2 |';
    const send = async (content: Record<string, unknown>) => {
      const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:3' }));
      await routeTelegramRichOrLegacy({
        message: { kind: 'chat', content },
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver: vi.fn(async () => 'legacy'),
      });
      return (richSend.mock.calls[0] as unknown as [{ markdown: string }])[0].markdown;
    };

    it('keeps the pipe table of an ordinary message', async () => {
      expect(await send({ text: table })).toBe(table);
    });

    it('writes the table of a lesson explanation as a compact table', async () => {
      expect(await send({ text: table, compact_tables: true })).toContain('<table compact>');
    });
  });

  describe('legacy text', () => {
    it('writes folded blocks out as a bold heading over the body', () => {
      const message = { kind: 'chat', content: { text: '<details><summary>例子</summary>\n\n正文\n\n</details>' } };
      expect(withPlainRichBlocks(message)).toEqual({ kind: 'chat', content: { text: '**例子**\n\n正文' } });
      const plain = { kind: 'chat', content: { text: 'plain' } };
      expect(withPlainRichBlocks(plain)).toBe(plain);
    });
  });

  it('sends via rich and returns its id; legacy never invoked', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:7' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    const id = await routeTelegramRichOrLegacy({
      message: baseMsg,
      threadId: 'telegram:-100:9',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    expect(id).toBe('-100:7');
    expect(richSend).toHaveBeenCalledWith({ chat_id: '-100', message_thread_id: 9, markdown: 'hello' });
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('falls back to legacy on an atomic rejection (no duplicate)', async () => {
    const richSend = vi.fn(async () => ({ ok: false as const, reason: 'bad markdown' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    const id = await routeTelegramRichOrLegacy({
      message: baseMsg,
      threadId: 'telegram:-100',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    expect(id).toBe('legacy-id');
    expect(richSend).toHaveBeenCalledOnce();
    expect(legacyDeliver).toHaveBeenCalledOnce();
  });

  it('throws DeadTargetDeliveryError and does NOT fall back to legacy on a dead-target rejection', async () => {
    const richSend = vi.fn(async () => ({
      ok: false as const,
      reason: 'Forbidden: bot was blocked by the user',
      dead: true as const,
    }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    const promise = routeTelegramRichOrLegacy({
      message: baseMsg,
      threadId: 'telegram:-100',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    await expect(promise).rejects.toBeInstanceOf(DeadTargetDeliveryError);
    expect(richSend).toHaveBeenCalledOnce();
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('uses legacy and never attempts rich when the kill switch is off', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: 'x' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    await routeTelegramRichOrLegacy({
      message: baseMsg,
      threadId: 'telegram:-100',
      platformId: 'telegram:-100',
      richTextEnabled: false,
      richSend,
      legacyDeliver,
    });
    expect(richSend).not.toHaveBeenCalled();
    expect(legacyDeliver).toHaveBeenCalledOnce();
  });

  it('uses legacy for non-candidate messages (edit op) without attempting rich', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: 'x' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    await routeTelegramRichOrLegacy({
      message: { kind: 'chat', content: { operation: 'edit', messageId: '1', text: 'edited' } },
      threadId: 'telegram:-100',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    expect(richSend).not.toHaveBeenCalled();
    expect(legacyDeliver).toHaveBeenCalledOnce();
  });

  it('falls back to legacy split above the documented 32768-codepoint limit', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: 'x' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    await routeTelegramRichOrLegacy({
      message: { kind: 'chat', content: { text: 'a'.repeat(32769) } },
      threadId: 'telegram:-100',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    expect(richSend).not.toHaveBeenCalled();
    expect(legacyDeliver).toHaveBeenCalledOnce();
  });

  it('propagates a transient throw and does NOT fall back in-band (no double-send)', async () => {
    const richSend = vi.fn(async () => {
      throw new Error('transient 503');
    });
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    await expect(
      routeTelegramRichOrLegacy({
        message: baseMsg,
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).rejects.toThrow(/transient 503/);
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('sends at exactly the documented codepoint ceiling', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:1' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    await routeTelegramRichOrLegacy({
      message: { kind: 'chat', content: { text: 'a'.repeat(32768) } },
      threadId: 'telegram:-100',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    expect(richSend).toHaveBeenCalledOnce();
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('passes content.markdown (not text) verbatim through to the rich send', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:1' }));
    const legacyDeliver = vi.fn(async () => 'legacy-id');
    await routeTelegramRichOrLegacy({
      message: { kind: 'chat', content: { markdown: '# md', text: 'plain' } },
      threadId: 'telegram:-100:9',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richSend,
      legacyDeliver,
    });
    expect(richSend).toHaveBeenCalledWith({ chat_id: '-100', message_thread_id: 9, markdown: '# md' });
  });

  it('normalizes LaTeX delimiters and carries raw reply markup into rich send', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:1' }));
    const replyMarkup = { inline_keyboard: [[{ text: 'ok', callback_data: 'fb:ok' }]] };
    await routeTelegramRichOrLegacy({
      message: { kind: 'chat', content: { text: '\\(x\\)', inline_keyboard: replyMarkup.inline_keyboard } },
      threadId: 'telegram:-100:9',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      replyMarkup,
      richSend,
      legacyDeliver: vi.fn(async () => 'legacy'),
    });
    expect(richSend).toHaveBeenCalledWith({
      chat_id: '-100',
      message_thread_id: 9,
      markdown: '$x$',
      reply_markup: replyMarkup,
    });
  });

  it('retries definite format rejection as escaped rich HTML before legacy', async () => {
    const richSend = vi
      .fn()
      .mockResolvedValueOnce({ ok: false as const, reason: 'Bad Request: RICH_MESSAGE_URL_INVALID' })
      .mockResolvedValueOnce({ ok: true as const, id: '-100:2' });
    const legacyDeliver = vi.fn(async () => 'legacy');
    await expect(
      routeTelegramRichOrLegacy({
        message: { kind: 'chat', content: { text: '<bad> & \\(x\\)' } },
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).resolves.toBe('-100:2');
    expect(richSend.mock.calls[1]![0]).toMatchObject({ html: '&lt;bad&gt; &amp; $x$' });
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('retries missing remote media as media-free Rich Markdown without flattening the reply', async () => {
    const imageUrl = 'https://www.artic.edu/iiif/2/34f09257-4c7f-3421-7396-e9dba321258a/full/843,/0/default.jpg';
    const richSend = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'Bad Request: RICH_MESSAGE_PHOTO_NO_MEDIA_FOUND',
      })
      .mockResolvedValueOnce({ ok: true as const, id: '-100:3' });
    const legacyDeliver = vi.fn(async () => 'legacy');

    await expect(
      routeTelegramRichOrLegacy({
        message: { kind: 'chat', content: { text: `## Lesson\n\n![](${imageUrl})\n\n**Body**` } },
        threadId: 'telegram:-100:9',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).resolves.toBe('-100:3');

    expect(richSend).toHaveBeenCalledTimes(2);
    expect(richSend.mock.calls[1]![0]).toEqual({
      chat_id: '-100',
      message_thread_id: 9,
      markdown: `## Lesson\n\n[Media](${imageUrl})\n\n**Body**`,
      reply_markup: undefined,
    });
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('propagates a transient media-link retry without falling back in-band', async () => {
    const imageUrl = 'https://example.com/image.jpg';
    const richSend = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'Bad Request: RICH_MESSAGE_PHOTO_NO_MEDIA_FOUND',
      })
      .mockRejectedValueOnce(new Error('transient 503'));
    const legacyDeliver = vi.fn(async () => 'legacy');

    await expect(
      routeTelegramRichOrLegacy({
        message: { kind: 'chat', content: { text: `## Lesson\n\n![](${imageUrl})` } },
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).rejects.toThrow('transient 503');

    expect(richSend).toHaveBeenCalledTimes(2);
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('uses the media-free source if the rich media retry also needs escaped HTML', async () => {
    const imageUrl = 'https://example.com/image.jpg';
    const richSend = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'Bad Request: RICH_MESSAGE_PHOTO_NO_MEDIA_FOUND',
      })
      .mockResolvedValueOnce({ ok: false as const, reason: 'Bad Request: RICH_MESSAGE_URL_INVALID' })
      .mockResolvedValueOnce({ ok: true as const, id: '-100:4' });
    const legacyDeliver = vi.fn(async () => 'legacy');

    await expect(
      routeTelegramRichOrLegacy({
        message: { kind: 'chat', content: { text: `<bad>\n\n![](${imageUrl})` } },
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).resolves.toBe('-100:4');

    expect(richSend).toHaveBeenCalledTimes(3);
    expect(richSend.mock.calls[2]![0]).toMatchObject({
      html: `&lt;bad&gt;\n\n[Media](${imageUrl})`,
    });
    expect(legacyDeliver).not.toHaveBeenCalled();
  });
});

describe('routeTelegramExplicitBlocksOrLegacy', () => {
  const blocks = [
    { type: 'heading', size: 5, text: '社会 · 公共安全' },
    {
      type: 'list',
      items: [{ type: '1', value: 3, blocks: [{ type: 'paragraph', text: '第三条' }] }],
    },
  ];

  it('sends explicit blocks with unchanged reply markup', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:8' }));
    const legacyDeliver = vi.fn(async () => 'legacy');
    const replyMarkup = { inline_keyboard: [[{ text: '3 👎', callback_data: 'fb:x' }]] };
    await expect(
      routeTelegramExplicitBlocksOrLegacy({
        blocks,
        threadId: 'telegram:-100:337',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        replyMarkup,
        richSend,
        legacyDeliver,
      }),
    ).resolves.toBe('-100:8');
    expect(richSend).toHaveBeenCalledWith({
      chat_id: '-100',
      message_thread_id: 337,
      blocks,
      reply_markup: replyMarkup,
    });
    expect(legacyDeliver).not.toHaveBeenCalled();
  });

  it('sends old or split digest payloads without blocks directly through legacy', async () => {
    const richSend = vi.fn(async () => ({ ok: true as const, id: '-100:8' }));
    const legacyDeliver = vi.fn(async () => 'legacy');
    await expect(
      routeTelegramExplicitBlocksOrLegacy({
        blocks: null,
        threadId: 'telegram:-100:337',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).resolves.toBe('legacy');
    expect(richSend).not.toHaveBeenCalled();
    expect(legacyDeliver).toHaveBeenCalledOnce();
  });

  it('falls back only after a definite atomic block rejection', async () => {
    const richSend = vi.fn(async () => ({ ok: false as const, reason: 'Bad Request: invalid blocks' }));
    const legacyDeliver = vi.fn(async () => 'legacy');
    await expect(
      routeTelegramExplicitBlocksOrLegacy({
        blocks,
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).resolves.toBe('legacy');
    expect(richSend).toHaveBeenCalledOnce();
    expect(legacyDeliver).toHaveBeenCalledOnce();
  });

  it('propagates transient block failures without a second in-band send', async () => {
    const richSend = vi.fn(async () => {
      throw new Error('transient 503');
    });
    const legacyDeliver = vi.fn(async () => 'legacy');
    await expect(
      routeTelegramExplicitBlocksOrLegacy({
        blocks,
        threadId: 'telegram:-100',
        platformId: 'telegram:-100',
        richTextEnabled: true,
        richSend,
        legacyDeliver,
      }),
    ).rejects.toThrow('transient 503');
    expect(legacyDeliver).not.toHaveBeenCalled();
  });
});

describe('rich message edits', () => {
  it('decodes the numeric message id from the canonical platform id', () => {
    expect(decodeTelegramMessageId('-1000000000001:3377')).toBe(3377);
    expect(decodeTelegramMessageId('invalid')).toBeNull();
  });

  it('POSTs editMessageText.rich_message and accepts a successful Message result', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(init?.body as string)).toEqual({
        chat_id: '-100',
        message_id: 7,
        rich_message: { markdown: '$x$' },
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }),
    ).resolves.toEqual({
      ok: true,
    });
  });

  it('treats Telegram 400 message is not modified as a completed rich edit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }),
            {
              status: 400,
            },
          ),
      ),
    );

    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }),
    ).resolves.toEqual({ ok: true });
  });

  it("recognizes Telegram's detailed already-modified response but no other 400", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description:
                'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
            }),
            { status: 400 },
          ),
      ),
    );
    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }),
    ).resolves.toEqual({
      ok: true,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }),
            {
              status: 400,
            },
          ),
      ),
    );
    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }),
    ).resolves.toEqual({
      ok: false,
      reason: 'Bad Request: message to edit not found',
    });
  });

  it('records an already-modified rich edit part so a retry does not call Telegram again', async () => {
    const completed = new Set<string>();
    const receiptController: PlatformCallReceiptController = {
      async send(part, call) {
        const key = JSON.stringify(part);
        if (completed.has(key)) return undefined;
        const result = await call();
        completed.add(key);
        return result;
      },
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }),
          {
            status: 400,
          },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }, receiptController),
    ).resolves.toEqual({ ok: true });
    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }, receiptController),
    ).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(completed.size).toBe(1);
  });

  it('carries a rich edit retry_after to delivery retry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 45 } }), {
            status: 429,
          }),
      ),
    );
    await expect(
      editTelegramRichMessage('token', { chat_id: '-100', message_id: 7, markdown: '$x$' }),
    ).rejects.toMatchObject({
      name: 'RetryAfterDeliveryError',
      retryAfterMs: 45_000,
    } satisfies Partial<RetryAfterDeliveryError>);
  });

  it('normalizes and sends a rich edit without invoking legacy edit', async () => {
    const richEdit = vi.fn(async () => ({ ok: true as const }));
    const legacyEdit = vi.fn(async () => undefined);
    await routeTelegramRichEditOrLegacy({
      message: { kind: 'chat', content: { operation: 'edit', messageId: '-100:7', text: '\\[x\\]' } },
      threadId: 'telegram:-100:9',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richEdit,
      legacyEdit,
    });
    expect(richEdit).toHaveBeenCalledWith({ chat_id: '-100', message_id: 7, markdown: '$$x$$' });
    expect(legacyEdit).not.toHaveBeenCalled();
  });

  it('retries a rich edit with media links when Telegram cannot fetch the remote media', async () => {
    const imageUrl = 'https://www.artic.edu/iiif/2/34f09257-4c7f-3421-7396-e9dba321258a/full/843,/0/default.jpg';
    const richEdit = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'Bad Request: RICH_MESSAGE_PHOTO_NO_MEDIA_FOUND',
      })
      .mockResolvedValueOnce({ ok: true as const });
    const legacyEdit = vi.fn(async () => undefined);

    await routeTelegramRichEditOrLegacy({
      message: {
        kind: 'chat',
        content: { operation: 'edit', messageId: '-100:7', text: `## Lesson\n\n![](${imageUrl})\n\n**Body**` },
      },
      threadId: 'telegram:-100:9',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richEdit,
      legacyEdit,
    });

    expect(richEdit).toHaveBeenCalledTimes(2);
    expect(richEdit.mock.calls[1]![0]).toEqual({
      chat_id: '-100',
      message_id: 7,
      markdown: `## Lesson\n\n[Media](${imageUrl})\n\n**Body**`,
    });
    expect(legacyEdit).not.toHaveBeenCalled();
  });
});

describe('selectTelegramOutboundPath', () => {
  it('routes telegram_voice to the voice path (must win before rich)', () => {
    expect(selectTelegramOutboundPath({ kind: 'telegram_voice', content: { caption: 'x' } })).toBe('voice');
  });

  it('routes γ inline_keyboard chat to the keyboard path (must win before rich)', () => {
    expect(selectTelegramOutboundPath({ kind: 'chat', content: { text: 'x', inline_keyboard: [[]] } })).toBe(
      'keyboard',
    );
  });

  it('routes plain chat text to rich-or-legacy', () => {
    expect(selectTelegramOutboundPath({ kind: 'chat', content: { text: 'hello' } })).toBe('rich-or-legacy');
  });

  it('routes a direct send to the direct path with or without a keyboard or blocks', () => {
    expect(selectTelegramOutboundPath({ kind: 'chat', content: { text: 'x', telegram_direct: {} } })).toBe('keyboard');
    expect(
      selectTelegramOutboundPath({
        kind: 'chat',
        content: { text: 'x', telegram_direct: { blocks: [{ type: 'p' }] } },
      }),
    ).toBe('keyboard');
    expect(telegramDirectSend({ telegram_direct: { blocks: [1] } })).toEqual({ blocks: [1] });
    expect(telegramDirectSend({ telegram_direct: true })).toBeNull();
    expect(telegramDirectSend({ telegram_direct: [] })).toBeNull();
  });

  it('routes edits, non-chat kinds, and keyboard-without-text to rich-or-legacy', () => {
    expect(
      selectTelegramOutboundPath({ kind: 'chat', content: { operation: 'edit', messageId: '1', text: 'e' } }),
    ).toBe('rich-or-legacy');
    expect(selectTelegramOutboundPath({ kind: 'widget_attachment', content: { text: 'x' } })).toBe('rich-or-legacy');
    expect(selectTelegramOutboundPath({ kind: 'chat', content: { inline_keyboard: [[]] } })).toBe('rich-or-legacy');
  });
});

describe('registerChannelAdapter(telegram) — startup', () => {
  it('does not wait for the progress cleanup during setup', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 200 })),
    );
    const wrapped = (await capturedRegistrations.telegram!.factory()) as {
      setup: (config: Record<string, unknown>) => Promise<void>;
    };
    const moved = await Promise.race([
      wrapped.setup({}).then(
        () => 'moved on',
        () => 'moved on',
      ),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 2000)),
    ]);
    expect(moved).toBe('moved on');
  });
});

describe('registerChannelAdapter(telegram) — legacy send length wiring', () => {
  it('splits an oversized legacy send into multiple bounded messages instead of truncating the tail', async () => {
    const registration = capturedRegistrations.telegram;
    expect(registration, "telegram.ts must register under 'telegram' for this test to reach its factory").toBeDefined();

    const wrapped = (await registration!.factory()) as {
      deliver: (
        platformId: string,
        threadId: string | null,
        message: { kind: string; content: unknown },
      ) => Promise<string | undefined>;
    };
    expect(wrapped).toBeTruthy();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 200 })),
    );

    const marker = 'TAILMARKERPRESENT';
    let longText = '';
    while (longText.length < 9000) longText += 'padding word ';
    longText += marker;

    await wrapped.deliver('telegram:-1001', null, { kind: 'chat', content: { text: longText } });

    const raw = (createTelegramAdapter as unknown as { mock: { results: Array<{ value: unknown }> } }).mock.results;
    const adapterInstance = raw[raw.length - 1]!.value as {
      __postMessageCalls: Array<{ message: { markdown?: string } }>;
    };
    const calls = adapterInstance.__postMessageCalls;

    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect((call.message.markdown ?? '').length).toBeLessThanOrEqual(4096);
    }
    const joined = calls.map((c) => c.message.markdown ?? '').join('');
    expect(joined).toContain(marker);
  });

  it('retries a failed legacy split without resending its accepted first Telegram call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 200 })),
    );
    const registration = capturedRegistrations.telegram!;
    const wrapped = (await registration.factory()) as {
      deliver: (
        platformId: string,
        threadId: string | null,
        message: { kind: string; content: unknown },
        receiptController?: PlatformCallReceiptController,
      ) => Promise<string | undefined>;
    };
    const completed = new Map<string, string | undefined>();
    const keyFor = (part: PlatformCallPart) =>
      JSON.stringify({
        kind: part.kind,
        content: part.content,
        files: part.files?.map((file) => ({
          filename: file.filename,
          mimeType: file.mimeType,
          data: file.data.toString('base64'),
        })),
      });
    const receiptController: PlatformCallReceiptController = {
      async send(part, call) {
        const key = keyFor(part);
        if (completed.has(key)) return completed.get(key);
        const id = await call();
        completed.set(key, id);
        return id;
      },
    };
    telegramSdkMocks.failPostMessageCall = 2;
    const longText = Array.from({ length: 900 }, (_, index) => `paragraph-${index} padding`).join(' ');

    await expect(
      wrapped.deliver('telegram:-1001', null, { kind: 'chat', content: { text: longText } }, receiptController),
    ).rejects.toThrow('simulated Telegram legacy chunk failure');
    await expect(
      wrapped.deliver('telegram:-1001', null, { kind: 'chat', content: { text: longText } }, receiptController),
    ).resolves.toBeTruthy();

    const raw = (createTelegramAdapter as unknown as { mock: { results: Array<{ value: unknown }> } }).mock.results;
    const adapterInstance = raw[raw.length - 1]!.value as {
      __postMessageCalls: Array<{ message: { markdown?: string } }>;
    };
    const firstChunk = adapterInstance.__postMessageCalls[0]!.message.markdown;
    expect(adapterInstance.__postMessageCalls.filter((call) => call.message.markdown === firstChunk)).toHaveLength(1);
  });
});

describe('registerChannelAdapter(telegram) — several files that are not all images', () => {
  type Deliver = (
    platformId: string,
    threadId: string | null,
    message: { kind: string; content: unknown; files?: Array<{ filename: string; data: Buffer; mimeType?: string }> },
    receiptController?: PlatformCallReceiptController,
  ) => Promise<string | undefined>;

  const files = () => [
    { filename: 'report.pdf', data: Buffer.from('pdf-bytes'), mimeType: 'application/pdf' },
    { filename: 'chart.png', data: Buffer.from('png-bytes'), mimeType: 'image/png' },
    { filename: 'rows.csv', data: Buffer.from('csv-bytes'), mimeType: 'text/csv' },
  ];

  interface Sent {
    method: string;
    filename?: string;
    caption: string | null;
  }

  function stubTelegram(fail: (method: string, filename?: string) => Response | undefined = () => undefined) {
    const sent: Sent[] = [];
    let nextId = 100;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').pop()!;
        if (method === 'getMe' || method === 'getWebhookInfo' || method === 'deleteWebhook') {
          return new Response(JSON.stringify({ ok: false }), { status: 200 });
        }
        const form = init?.body instanceof FormData ? init.body : undefined;
        const field = { sendDocument: 'document', sendPhoto: 'photo', sendVideo: 'video', sendAudio: 'audio' }[method];
        const filename = field ? (form?.get(field) as File | null)?.name : undefined;
        const refused = fail(method, filename);
        if (refused) return refused;
        sent.push({ method, filename, caption: form ? (form.get('caption') as string | null) : null });
        return Response.json({ ok: true, result: { chat: { id: -1001 }, message_id: nextId++ } });
      }),
    );
    return sent;
  }

  async function adapter(): Promise<Deliver> {
    return ((await capturedRegistrations.telegram!.factory()) as { deliver: Deliver }).deliver;
  }

  function receipts(): PlatformCallReceiptController {
    const completed = new Map<string, string | undefined>();
    const keyFor = (part: PlatformCallPart) =>
      JSON.stringify({
        kind: part.kind,
        content: part.content,
        files: part.files?.map((file) => ({ filename: file.filename, data: file.data.toString('base64') })),
      });
    return {
      async send(part, call) {
        const key = keyFor(part);
        if (completed.has(key)) return completed.get(key);
        const id = await call();
        completed.set(key, id);
        return id;
      },
    };
  }

  it('sends every file in order on the per-file path, with the text as the caption of the first only', async () => {
    const sent = stubTelegram();
    const deliver = await adapter();

    await deliver('telegram:-1001', null, { kind: 'chat', content: { text: '本周数据' }, files: files() });

    expect(sent).toEqual([
      { method: 'sendDocument', filename: 'report.pdf', caption: '本周数据' },
      { method: 'sendPhoto', filename: 'chart.png', caption: null },
      { method: 'sendDocument', filename: 'rows.csv', caption: null },
    ]);
  });

  it('sends every file in order when the reply has no text', async () => {
    const sent = stubTelegram();
    const deliver = await adapter();

    await deliver('telegram:-1001', null, { kind: 'chat', content: {}, files: files() });

    expect(sent.map((s) => [s.method, s.filename, s.caption])).toEqual([
      ['sendDocument', 'report.pdf', null],
      ['sendPhoto', 'chart.png', null],
      ['sendDocument', 'rows.csv', null],
    ]);
  });

  it('sends the files without a caption and the text with its keyboard last', async () => {
    const sent = stubTelegram();
    const deliver = await adapter();

    await deliver('telegram:-1001', null, {
      kind: 'chat',
      content: { text: '选一个', inline_keyboard: [[{ text: '好', callback_data: 'x:1' }]] },
      files: files(),
    });

    expect(sent.map((s) => [s.method, s.filename ?? null, s.caption])).toEqual([
      ['sendDocument', 'report.pdf', null],
      ['sendPhoto', 'chart.png', null],
      ['sendDocument', 'rows.csv', null],
      ['sendMessage', null, null],
    ]);
  });

  it('retries a failed file without resending the files Telegram already accepted', async () => {
    let refuseChart = true;
    const sent = stubTelegram((_method, filename) => {
      if (filename === 'chart.png' && refuseChart) {
        refuseChart = false;
        return new Response('{"ok":false,"description":"Internal Server Error"}', { status: 500 });
      }
      return undefined;
    });
    const deliver = await adapter();
    const controller = receipts();
    const message = { kind: 'chat', content: { text: '本周数据' }, files: files() };

    await expect(deliver('telegram:-1001', null, message, controller)).rejects.toThrow('sendPhoto failed: 500');
    await deliver('telegram:-1001', null, message, controller);

    expect(sent.map((s) => s.filename)).toEqual(['report.pdf', 'chart.png', 'rows.csv']);
  });

  it('stops at a dead destination instead of sending the remaining files', async () => {
    const sent = stubTelegram((_method, filename) =>
      filename === 'chart.png'
        ? new Response('{"ok":false,"description":"Forbidden: bot was blocked by the user"}', { status: 403 })
        : undefined,
    );
    const deliver = await adapter();

    await expect(
      deliver('telegram:-1001', null, { kind: 'chat', content: { text: 'x' }, files: files() }),
    ).rejects.toBeInstanceOf(DeadTargetDeliveryError);
    expect(sent.map((s) => s.filename)).toEqual(['report.pdf']);
  });

  it('sends the other files when Telegram refuses one, then ends the delivery as a permanent failure', async () => {
    const sent = stubTelegram((_method, filename) =>
      filename === 'report.pdf'
        ? Response.json(
            { ok: false, error_code: 400, description: 'Bad Request: file must be non-empty' },
            { status: 400 },
          )
        : undefined,
    );
    const deliver = await adapter();
    const controller = receipts();

    const promise = deliver('telegram:-1001', null, { kind: 'chat', content: {}, files: files() }, controller);
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(promise).rejects.not.toBeInstanceOf(DeadTargetDeliveryError);
    await expect(promise).rejects.toMatchObject({ reason: 'telegram-media-rejected' });
    expect(sent.map((s) => [s.method, s.filename])).toEqual([
      ['sendPhoto', 'chart.png'],
      ['sendDocument', 'rows.csv'],
    ]);
  });

  it('sends a refused image in the sequence as a file instead', async () => {
    const sent = stubTelegram((method) =>
      method === 'sendPhoto'
        ? Response.json(
            { ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' },
            { status: 400 },
          )
        : undefined,
    );
    const deliver = await adapter();

    await deliver('telegram:-1001', null, { kind: 'chat', content: { text: '本周数据' }, files: files() });

    expect(sent).toEqual([
      { method: 'sendDocument', filename: 'report.pdf', caption: '本周数据' },
      { method: 'sendDocument', filename: 'chart.png', caption: null },
      { method: 'sendDocument', filename: 'rows.csv', caption: null },
    ]);
  });

  it('logs no dropped-file warning when the files go out in one rich message', async () => {
    telegramEnv.richText = '1';
    const warn = vi.spyOn(log, 'warn');
    const sent = stubTelegram();
    const deliver = await adapter();

    await deliver('telegram:-1001', null, { kind: 'chat', content: { text: '本周数据' }, files: files() });

    expect(sent.map((s) => s.method)).toEqual(['sendRichMessage']);
    expect(warn.mock.calls.map(([message]) => message)).not.toContainEqual(expect.stringMatching(/dropped/));
  });

  it('sends every file once when Telegram refuses the rich message', async () => {
    telegramEnv.richText = '1';
    const sent = stubTelegram((method) =>
      method === 'sendRichMessage'
        ? new Response('{"ok":false,"description":"Bad Request: RICH_MESSAGE_INVALID"}', { status: 400 })
        : undefined,
    );
    const deliver = await adapter();

    await deliver('telegram:-1001', null, { kind: 'chat', content: { text: '本周数据' }, files: files() });

    expect(sent.map((s) => [s.method, s.filename, s.caption])).toEqual([
      ['sendDocument', 'report.pdf', '本周数据'],
      ['sendPhoto', 'chart.png', null],
      ['sendDocument', 'rows.csv', null],
    ]);
  });
});

describe('registerChannelAdapter(telegram) — display cards', () => {
  type Deliver = (
    platformId: string,
    threadId: string | null,
    message: { kind: string; content: unknown },
  ) => Promise<string | undefined>;

  const displayCard = (fallbackText: string) => ({
    kind: 'chat-sdk',
    content: { type: 'card', card: { title: '本周安排', description: '周三组会' }, fallbackText },
  });

  function stubTelegram() {
    const bodies: Array<{ method: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').pop()!;
        if (method !== 'sendRichMessage') return new Response(JSON.stringify({ ok: false }), { status: 200 });
        bodies.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return Response.json({ ok: true, result: { chat: { id: -1001 }, message_id: 7 } });
      }),
    );
    return bodies;
  }

  async function adapter(): Promise<{ deliver: Deliver; postedMarkdown: () => string[] }> {
    const wrapped = (await capturedRegistrations.telegram!.factory()) as { deliver: Deliver };
    const raw = (createTelegramAdapter as unknown as { mock: { results: Array<{ value: unknown }> } }).mock.results;
    const sdk = raw[raw.length - 1]!.value as { __postMessageCalls: Array<{ message: { markdown?: string } }> };
    return {
      deliver: wrapped.deliver,
      postedMarkdown: () => sdk.__postMessageCalls.map((call) => call.message.markdown ?? ''),
    };
  }

  it('sends the card fallback text on the legacy path', async () => {
    stubTelegram();
    const { deliver, postedMarkdown } = await adapter();

    const id = await deliver('telegram:-1001', null, displayCard('本周安排：周三组会'));

    expect(postedMarkdown()).toEqual(['本周安排：周三组会']);
    expect(id).toBeTruthy();
  });

  it('sends the card fallback text as a rich message when rich text is on', async () => {
    telegramEnv.richText = '1';
    const sent = stubTelegram();
    const { deliver, postedMarkdown } = await adapter();

    const id = await deliver('telegram:-1001', null, displayCard('本周安排：周三组会'));

    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.rich_message).toEqual({ markdown: '本周安排：周三组会' });
    expect(postedMarkdown()).toEqual([]);
    expect(id).toBe('-1001:7');
  });

  it('fails permanently instead of reporting delivery when the card has no fallback text', async () => {
    stubTelegram();
    const { deliver, postedMarkdown } = await adapter();

    const sending = deliver('telegram:-1001', null, displayCard('   '));

    await expect(sending).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(sending).rejects.toMatchObject({
      reason: 'display-card-without-fallback',
      errorClass: 'PayloadError',
    });
    expect(postedMarkdown()).toEqual([]);
  });
});

describe('createPairingInterceptor', () => {
  const baseMessage = {
    id: 'm1',
    kind: 'chat-sdk' as const,
    content: {},
    timestamp: '2026-07-26T00:00:00.000Z',
    isMention: false,
  };

  it('propagates (does not discard) the host onInbound promise on the no-username fail-open path', async () => {
    let resolveHost: (() => void) | undefined;
    const hostOnInbound = vi.fn(() => new Promise<void>((resolve) => (resolveHost = resolve)));
    const interceptor = createPairingInterceptor(Promise.resolve(null), hostOnInbound, 'test-token');

    let settled = false;
    const result = Promise.resolve(interceptor('telegram:-100', null, baseMessage));
    void result.then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(hostOnInbound).toHaveBeenCalledOnce());
    expect(settled).toBe(false);

    resolveHost!();
    await result;
    expect(settled).toBe(true);
  });

  it('propagates the host onInbound promise on the no-pairing-code path too', async () => {
    let resolveHost: (() => void) | undefined;
    const hostOnInbound = vi.fn(() => new Promise<void>((resolve) => (resolveHost = resolve)));
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token');

    let settled = false;
    const result = Promise.resolve(
      interceptor('telegram:-100', null, {
        ...baseMessage,
        content: { text: 'not a pairing code, just a normal message' },
      }),
    );
    void result.then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(hostOnInbound).toHaveBeenCalledOnce());
    expect(settled).toBe(false);

    resolveHost!();
    await result;
    expect(settled).toBe(true);
  });
});

describe('fetchBotUsername', () => {
  it('passes an AbortSignal to fetch so a hung request cannot block indefinitely', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, result: { username: 'mybot' } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchBotUsername('test-token');

    expect(fetchMock).toHaveBeenCalledOnce();
    const init = fetchMock.mock.calls[0]![1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('reader messages', () => {
  const keyboard = { inline_keyboard: [[{ text: '收起', callback_data: 'rr:erd_x:collapse:0' }]] };
  const reading = { html: '<b>标题</b><br>正文', markdownV2: '*标题*\n正文', text: '标题\n正文' };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const calls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url, init]) => [
      String(url).split('/').at(-1),
      JSON.parse((init as RequestInit).body as string),
    ]);

  it('telegramReadingText reads the reader forms only when rich HTML is present', () => {
    expect(telegramReadingText({ text: 'a' })).toBeNull();
    expect(telegramReadingText({ text: 'a', reading_rich_html: '<b>a</b>' })).toBeNull();
    expect(telegramReadingText({ text: 'a', reading_rich_html: '<b>a</b>', reading_markdown_v2: '*a*' })).toEqual({
      html: '<b>a</b>',
      markdownV2: '*a*',
      text: 'a',
    });
  });

  it('sends rich HTML with the keyboard', async () => {
    const fetchMock = vi.fn(async () => reply(200, { ok: true, result: { chat: { id: -100 }, message_id: 9 } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      sendTelegramReadingMessage(
        'token',
        { ...reading, chat_id: '-100', message_thread_id: 3, reply_markup: keyboard },
        true,
      ),
    ).resolves.toBe('-100:9');
    expect(calls(fetchMock)).toEqual([
      [
        'sendRichMessage',
        { chat_id: '-100', message_thread_id: 3, rich_message: { html: reading.html }, reply_markup: keyboard },
      ],
    ]);
  });

  it('falls back from rejected rich HTML to MarkdownV2, then to plain text', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: RICH_MESSAGE_PARSE_FAILED' }))
      .mockResolvedValueOnce(reply(400, { ok: false, description: "Bad Request: can't parse entities" }))
      .mockResolvedValueOnce(reply(200, { ok: true, result: { chat: { id: -100 }, message_id: 10 } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      sendTelegramReadingMessage('token', { ...reading, chat_id: '-100', reply_markup: keyboard }, true),
    ).resolves.toBe('-100:10');
    expect(calls(fetchMock).map(([method, body]) => [method, body.text ?? body.rich_message, body.parse_mode])).toEqual(
      [
        ['sendRichMessage', { html: reading.html }, undefined],
        ['sendMessage', reading.markdownV2, 'MarkdownV2'],
        ['sendMessage', reading.text, undefined],
      ],
    );
  });

  it('asks Telegram to stay silent on both send paths when the notice is silent', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: RICH_MESSAGE_PARSE_FAILED' }))
      .mockResolvedValueOnce(reply(200, { ok: true, result: { chat: { id: -100 }, message_id: 12 } }));
    vi.stubGlobal('fetch', fetchMock);
    await sendTelegramReadingMessage('token', { ...reading, chat_id: '-100', disable_notification: true }, true);
    expect(calls(fetchMock).map(([, body]) => body.disable_notification)).toEqual([true, true]);
  });

  it('sends a collapsed quotation block as rich HTML and drops it in the MarkdownV2 fallback', async () => {
    const content = noticeContentWithExpandableQuote({
      body: '工作坊改到了 A 楼 305。',
      quote: '查了什么：课程办公室 11 月 18 日的邮件',
      fallback: '工作坊改到了 A 楼 305。\n\n查了什么：课程办公室 11 月 18 日的邮件',
    });
    const forms = telegramReadingText(content as unknown as Record<string, unknown>)!;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: RICH_MESSAGE_PARSE_FAILED' }))
      .mockResolvedValueOnce(reply(200, { ok: true, result: { chat: { id: -100 }, message_id: 13 } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(sendTelegramReadingMessage('token', { ...forms, chat_id: '-100' }, true)).resolves.toBe('-100:13');
    const [[, rich], [, fallback]] = calls(fetchMock);
    expect(rich.rich_message.html).toContain('<blockquote expandable>查了什么：课程办公室');
    expect(fallback.parse_mode).toBe('MarkdownV2');
    expect(fallback.text).toContain('查了什么：');
    expect(fallback.text).not.toContain('**>');
  });

  it('skips rich HTML when rich text is disabled', async () => {
    const fetchMock = vi.fn(async () => reply(200, { ok: true, result: { chat: { id: -100 }, message_id: 11 } }));
    vi.stubGlobal('fetch', fetchMock);
    await sendTelegramReadingMessage('token', { ...reading, chat_id: '-100' }, false);
    expect(calls(fetchMock).map(([method, body]) => [method, body.parse_mode])).toEqual([
      ['sendMessage', 'MarkdownV2'],
    ]);
  });

  it('edits with rich HTML and keeps the keyboard, falling back the same way', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: RICH_MESSAGE_PARSE_FAILED' }))
      .mockResolvedValueOnce(reply(400, { ok: false, description: "Bad Request: can't parse entities" }))
      .mockResolvedValueOnce(reply(200, { ok: true, result: true }));
    vi.stubGlobal('fetch', fetchMock);
    await editTelegramReadingMessage(
      'token',
      { ...reading, chat_id: -100, message_id: 12, reply_markup: keyboard },
      true,
    );
    expect(calls(fetchMock)).toEqual([
      [
        'editMessageText',
        { chat_id: '-100', message_id: 12, rich_message: { html: reading.html }, reply_markup: keyboard },
      ],
      [
        'editMessageText',
        { chat_id: -100, message_id: 12, reply_markup: keyboard, text: reading.markdownV2, parse_mode: 'MarkdownV2' },
      ],
      ['editMessageText', { chat_id: -100, message_id: 12, reply_markup: keyboard, text: reading.text }],
    ]);
  });

  it('does not degrade to plain text when the MarkdownV2 edit fails for a reason other than 400', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: RICH_MESSAGE_PARSE_FAILED' }))
        .mockResolvedValueOnce(reply(403, { ok: false, description: 'Forbidden: bot was kicked' })),
    );
    await expect(
      editTelegramReadingMessage('token', { ...reading, chat_id: -100, message_id: 14 }, true),
    ).rejects.toThrow('Telegram editMessageText failed: 403');
  });

  it('stops at a transient MarkdownV2 edit failure so delivery retries', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(reply(400, { ok: false, description: 'Bad Request: RICH_MESSAGE_PARSE_FAILED' }))
        .mockResolvedValueOnce(reply(502, { ok: false })),
    );
    await expect(
      editTelegramReadingMessage('token', { ...reading, chat_id: -100, message_id: 13 }, true),
    ).rejects.toBeInstanceOf(RetryAfterDeliveryError);
  });
});

describe('registerChannelAdapter(telegram) - reply preview mode', () => {
  it('shows progress in every kind of chat, and nowhere for an unknown id', async () => {
    const wrapped = (await capturedRegistrations.telegram!.factory()) as {
      streamingMode: (platformId: string, threadId: string | null) => string;
      updatePreview: (target: object, content: object) => Promise<{ ok: boolean; permanent?: boolean }>;
    };
    expect(wrapped.streamingMode('telegram:1001', null)).toBe('edit');
    expect(wrapped.streamingMode('telegram:1001', 'telegram:1001')).toBe('edit');
    expect(wrapped.streamingMode('telegram:-1001', null)).toBe('edit');
    expect(wrapped.streamingMode('telegram:-1001', 'telegram:-1001:55')).toBe('edit');
    expect(wrapped.streamingMode('telegram:1001', 'telegram:1001:7')).toBe('edit');
    expect(wrapped.streamingMode('garbage', null)).toBe('none');
    expect(wrapped.streamingMode('telegram:1001', 'telegram:1001:x')).toBe('none');
    await expect(
      wrapped.updatePreview(
        { platformId: 'garbage', threadId: null, turnId: 't' },
        { turnId: 't', seq: 1, tools: [], elapsedMs: 0 },
      ),
    ).resolves.toMatchObject({ ok: false, permanent: true });
  });
});

describe('registerChannelAdapter(telegram) - reply markup edit', () => {
  type Wrapped = {
    editReplyMarkup: (
      platformId: string,
      threadId: string | null,
      platformMessageId: string,
      buttons: Array<Array<{ text: string; data: string }>>,
    ) => Promise<void>;
  };

  const ok = () => new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  const sent = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url, init]) => [
      String(url).split('/').at(-1),
      (init as RequestInit | undefined)?.body ? JSON.parse(String((init as RequestInit).body)) : null,
    ]);

  it('replaces the keyboard under a delivered message, and removes it with an empty list', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const wrapped = (await capturedRegistrations.telegram!.factory()) as unknown as Wrapped;

    await wrapped.editReplyMarkup('telegram:-100', 'telegram:-100:11', 'telegram:-100:555', [
      [{ text: '✓ 举个例子', data: 'lhn:tok' }],
    ]);
    await wrapped.editReplyMarkup('telegram:-100', null, '556', []);

    const edits = sent(fetchMock).filter(([method]) => method === 'editMessageReplyMarkup');
    expect(edits).toEqual([
      [
        'editMessageReplyMarkup',
        {
          chat_id: -100,
          message_id: 555,
          reply_markup: { inline_keyboard: [[{ text: '✓ 举个例子', callback_data: 'lhn:tok' }]] },
        },
      ],
      ['editMessageReplyMarkup', { chat_id: -100, message_id: 556, reply_markup: { inline_keyboard: [] } }],
    ]);
  });

  it('refuses an id that is not a Telegram message', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const wrapped = (await capturedRegistrations.telegram!.factory()) as unknown as Wrapped;

    await expect(wrapped.editReplyMarkup('garbage', null, '5', [])).rejects.toThrow('not a telegram message');
    await expect(wrapped.editReplyMarkup('telegram:-100', null, 'not-a-number', [])).rejects.toThrow(
      'not a telegram message',
    );
    expect(sent(fetchMock).filter(([method]) => method === 'editMessageReplyMarkup')).toEqual([]);
  });
});

describe('Bot API reply decoding', () => {
  const reply = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('reads the sent message when a content field of the reply has an unexpected type', async () => {
    vi.stubGlobal(
      'fetch',
      reply({ ok: true, result: { chat: { id: -1, title: 7 }, message_id: 5, text: { odd: true } }, extra: [1] }),
    );
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).resolves.toEqual({
      ok: true,
      id: '-1:5',
    });
  });

  it('keeps a rejection description when the reply carries a field of an unknown type', async () => {
    vi.stubGlobal('fetch', reply({ ok: false, error_code: 400, description: 'Bad Request: nope', parameters: 3 }, 400));
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).resolves.toEqual({
      ok: false,
      reason: 'Bad Request: nope',
    });
  });

  it('treats a reply whose status cannot be read as a rejection, not a send', async () => {
    vi.stubGlobal('fetch', reply({ ok: 'yes', result: { chat: { id: -1 }, message_id: 5 } }));
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).resolves.toMatchObject({
      ok: false,
    });
    vi.stubGlobal('fetch', reply(null));
    await expect(sendTelegramRichMessage('token', { chat_id: '-1', markdown: 'x' })).resolves.toMatchObject({
      ok: false,
    });
  });

  it('treats an ok reply without a readable message as a rejection on the keyboard path', async () => {
    vi.stubGlobal('fetch', reply({ ok: true, result: { chat: 'x', message_id: 'y' } }));
    await expect(
      sendTelegramMessageWithKeyboard('token', { chat_id: '-1', text: 't', reply_markup: { inline_keyboard: [] } }),
    ).rejects.toThrow(/not-ok|returned/);
  });

  it('reads the bot username and ignores a username of the wrong type', async () => {
    vi.stubGlobal('fetch', reply({ ok: true, result: { username: 'some_bot', id: 1 } }));
    await expect(fetchBotUsername('token')).resolves.toBe('some_bot');
    vi.stubGlobal('fetch', reply({ ok: true, result: { username: 42 } }));
    await expect(fetchBotUsername('token')).resolves.toBeNull();
    vi.stubGlobal('fetch', reply({ ok: 1, result: { username: 'some_bot' } }));
    await expect(fetchBotUsername('token')).resolves.toBeNull();
  });
});

describe('coerceTelegramCallback', () => {
  const base = {
    id: 'cb1',
    data: 'fb:up:1:2',
    from: { id: 7, username: 'someone', language_code: 'xx' },
    message: {
      message_id: 3,
      chat: { id: -5, type: 'private', extra: true },
      reply_markup: {
        inline_keyboard: [
          [
            { text: 'a', callback_data: 'x' },
            { text: 'link', url: 'https://example.com' },
          ],
        ],
      },
    },
  };

  it('decodes a callback, dropping buttons without callback_data and keeping the rest', () => {
    expect(coerceTelegramCallback(base)).toEqual({
      id: 'cb1',
      data: 'fb:up:1:2',
      from: { id: 7, username: 'someone' },
      message: {
        message_id: 3,
        message_thread_id: undefined,
        chat: { id: -5, type: 'private' },
        reply_markup: { inline_keyboard: [[{ text: 'a', callback_data: 'x' }]] },
      },
    });
  });

  it('reads an odd optional field as absent and a malformed keyboard as no keyboard', () => {
    const decoded = coerceTelegramCallback({
      ...base,
      from: { id: 7, username: 9 },
      message: { ...base.message, message_thread_id: 'x', reply_markup: { inline_keyboard: 'nope' } },
    });
    expect(decoded?.from.username).toBeUndefined();
    expect(decoded?.message.message_thread_id).toBeUndefined();
    expect(decoded?.message.reply_markup).toBeUndefined();
  });

  it('rejects a callback whose identifying fields are unreadable', () => {
    expect(coerceTelegramCallback({ ...base, id: 1 })).toBeNull();
    expect(coerceTelegramCallback({ ...base, data: undefined })).toBeNull();
    expect(coerceTelegramCallback({ ...base, message: { ...base.message, message_id: 'x' } })).toBeNull();
    expect(coerceTelegramCallback(null)).toBeNull();
  });
});
