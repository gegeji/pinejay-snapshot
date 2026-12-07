import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@chat-adapter/telegram', () => ({ createTelegramAdapter: vi.fn(() => ({ name: 'telegram' })) }));
vi.mock('../../shared/channels/channel-registry.js', () => ({ registerChannelAdapter: () => undefined }));

import { QUESTION_CARD_TYPE } from '../../shared/channels/ask-question.js';
import type { OutboundFile } from '../../shared/channels/adapter.js';
import { DeadTargetDeliveryError, RetryAfterDeliveryError } from '../delivery/delivery-errors.js';
import { routeTelegramRichMediaOrFiles, sendTelegramRichMediaMessage, type RichSendResult } from './telegram.js';
import {
  buildTelegramRichMediaForm,
  planTelegramRichMedia,
  richMediaCandidate,
  TELEGRAM_RICH_MAX_MEDIA,
  TELEGRAM_RICH_UPLOAD_MAX_BYTES,
  telegramRichMediaPayload,
} from './telegram-rich-media.js';

const file = (filename: string, mimeType?: string, size = 4): OutboundFile => ({
  filename,
  mimeType,
  data: Buffer.alloc(size, 1),
});
const chat = (text: string, files: OutboundFile[], extra: Record<string, unknown> = {}) => ({
  kind: 'chat',
  content: { text, ...extra },
  files,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('richMediaCandidate', () => {
  it('accepts a chat message with text and one to fifty files', () => {
    expect(richMediaCandidate(chat('hello', [file('a.png', 'image/png')]))).toBe('hello');
    const fifty = Array.from({ length: TELEGRAM_RICH_MAX_MEDIA }, (_, i) => file(`${i}.txt`));
    expect(richMediaCandidate(chat('hi', fifty))).toBe('hi');
  });

  it('prefers content.markdown over content.text', () => {
    expect(
      richMediaCandidate({ kind: 'chat', content: { text: 'plain', markdown: '**md**' }, files: [file('a.txt')] }),
    ).toBe('**md**');
  });

  it('rejects no files, too many files, blank text and non-chat kinds', () => {
    expect(richMediaCandidate(chat('hi', []))).toBeNull();
    const many = Array.from({ length: TELEGRAM_RICH_MAX_MEDIA + 1 }, (_, i) => file(`${i}.txt`));
    expect(richMediaCandidate(chat('hi', many))).toBeNull();
    expect(richMediaCandidate(chat('   ', [file('a.txt')]))).toBeNull();
    expect(richMediaCandidate({ kind: 'chat', content: {}, files: [file('a.txt')] })).toBeNull();
    expect(richMediaCandidate({ ...chat('hi', [file('a.txt')]), kind: 'telegram_voice' })).toBeNull();
  });

  it('rejects edits, reactions, direct sends and question cards', () => {
    expect(richMediaCandidate(chat('hi', [file('a.txt')], { operation: 'edit' }))).toBeNull();
    expect(richMediaCandidate(chat('hi', [file('a.txt')], { operation: 'reaction' }))).toBeNull();
    expect(richMediaCandidate(chat('hi', [file('a.txt')], { telegram_direct: {} }))).toBeNull();
    expect(
      richMediaCandidate({
        kind: 'chat',
        content: { type: QUESTION_CARD_TYPE, questionId: 'q1', title: 'T', question: 'Q', options: [], text: 'Q' },
        files: [file('a.txt')],
      }),
    ).toBeNull();
  });
});

describe('planTelegramRichMedia', () => {
  it('classifies files by MIME and size and keeps the original order', () => {
    const plan = planTelegramRichMedia(
      [
        file('a.png', 'image/png'),
        file('b.svg', 'image/svg+xml'),
        file('c.jpg', 'image/jpeg', 10 * 1024 * 1024 + 1),
        file('d.mp4', 'video/mp4'),
        file('e.mp3', 'audio/mpeg'),
        file('f.pdf', 'application/pdf'),
        file('g.bin'),
      ],
      'body',
    )!;
    expect(plan.items.map((i) => [i.id, i.type])).toEqual([
      ['f1', 'photo'],
      ['f2', 'document'],
      ['f3', 'document'],
      ['f4', 'video'],
      ['f5', 'audio'],
      ['f6', 'document'],
      ['f7', 'document'],
    ]);
  });

  it('keeps a photo of exactly 10 MiB as a photo', () => {
    const plan = planTelegramRichMedia([file('a.png', 'image/png', 10 * 1024 * 1024)], 'x')!;
    expect(plan.items[0]!.type).toBe('photo');
  });

  it('infers the MIME type from the file name when the producer gave none', () => {
    const plan = planTelegramRichMedia([file('shot.png')], 'x')!;
    expect(plan.items[0]!.type).toBe('photo');
  });

  it('puts every media block first, one per paragraph, then a blank line and the body', () => {
    const plan = planTelegramRichMedia(
      [file('a.png', 'image/png'), file('b.pdf', 'application/pdf')],
      '# Title\n\ntext',
    )!;
    expect(plan.markdown).toBe('![](tg://photo?id=f1)\n\n![](tg://document?id=f2)\n\n# Title\n\ntext');
  });

  it('declares exactly the ids the markdown references, all with valid ids', () => {
    const files = Array.from({ length: 12 }, (_, i) => file(`${i}.png`, 'image/png'));
    const plan = planTelegramRichMedia(files, 'body')!;
    const payload = telegramRichMediaPayload(plan);
    const referenced = [...plan.markdown.matchAll(/tg:\/\/(photo|video|audio|document)\?id=([^)]+)\)/g)].map(
      (m) => m[2],
    );
    expect(payload.media.map((m) => m.id)).toEqual(referenced);
    expect(new Set(referenced).size).toBe(referenced.length);
    for (const entry of payload.media) {
      expect(entry.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(entry.media.media).toBe(`attach://${entry.id}`);
      expect(Object.keys(entry.media).sort()).toEqual(['media', 'type']);
    }
    expect(Object.keys(payload).sort()).toEqual(['markdown', 'media']);
  });

  it('declines a file over 50 MB, more than 50 files, or more than 32768 codepoints', () => {
    expect(
      planTelegramRichMedia([file('a.bin', 'application/zip', TELEGRAM_RICH_UPLOAD_MAX_BYTES + 1)], 'x'),
    ).toBeNull();
    expect(planTelegramRichMedia([file('a.bin', undefined, TELEGRAM_RICH_UPLOAD_MAX_BYTES)], 'x')).not.toBeNull();
    const many = Array.from({ length: TELEGRAM_RICH_MAX_MEDIA + 1 }, (_, i) => file(`${i}.txt`));
    expect(planTelegramRichMedia(many, 'x')).toBeNull();
    expect(planTelegramRichMedia([file('a.txt')], 'x'.repeat(32768))).toBeNull();
    expect(planTelegramRichMedia([file('a.txt')], 'x'.repeat(32000))).not.toBeNull();
  });
});

describe('buildTelegramRichMediaForm', () => {
  it('submits rich_message and reply_markup as JSON strings and each file in its own part', async () => {
    const plan = planTelegramRichMedia([file('a.png', 'image/png'), file('b.pdf', 'application/pdf')], 'body')!;
    const form = buildTelegramRichMediaForm({
      chat_id: '-100',
      message_thread_id: 7,
      reply_markup: { inline_keyboard: [[{ text: 'ok', callback_data: 'x' }]] },
      plan,
    });
    expect(form.get('chat_id')).toBe('-100');
    expect(form.get('message_thread_id')).toBe('7');
    expect(JSON.parse(form.get('rich_message') as string)).toEqual({
      markdown: plan.markdown,
      media: [
        { id: 'f1', media: { type: 'photo', media: 'attach://f1' } },
        { id: 'f2', media: { type: 'document', media: 'attach://f2' } },
      ],
    });
    expect(JSON.parse(form.get('reply_markup') as string)).toEqual({
      inline_keyboard: [[{ text: 'ok', callback_data: 'x' }]],
    });
    const f1 = form.get('f1') as File;
    expect(f1.name).toBe('a.png');
    expect(f1.type).toBe('image/png');
    expect(f1.size).toBe(4);
    expect((form.get('f2') as File).name).toBe('b.pdf');
  });

  it('omits the optional fields when absent', () => {
    const plan = planTelegramRichMedia([file('a.txt')], 'body')!;
    const form = buildTelegramRichMediaForm({ chat_id: '1', plan });
    expect(form.has('message_thread_id')).toBe(false);
    expect(form.has('reply_markup')).toBe(false);
  });
});

describe('sendTelegramRichMediaMessage', () => {
  const plan = planTelegramRichMedia([file('a.png', 'image/png')], 'body')!;
  const call = () => sendTelegramRichMediaMessage('token', { chat_id: '-1', plan });

  it('posts multipart to sendRichMessage and returns chat:message ids', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ ok: true, result: { message_id: 9, chat: { id: -1 } } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(call()).resolves.toEqual({ ok: true, id: '-1:9' });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.telegram.org/bottoken/sendRichMessage');
    expect(fetchMock.mock.calls[0]![1].body).toBeInstanceOf(FormData);
  });

  it('returns a definite rejection for a 400', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ ok: false, description: 'Bad Request: bad media' }), { status: 400 }),
      ),
    );
    await expect(call()).resolves.toEqual({ ok: false, reason: 'Bad Request: bad media' });
  });

  it('flags a dead target', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), {
            status: 403,
          }),
      ),
    );
    await expect(call()).resolves.toMatchObject({ ok: false, dead: true });
  });

  it('throws on 429, 5xx and network errors so delivery retries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 429 })),
    );
    await expect(call()).rejects.toBeInstanceOf(RetryAfterDeliveryError);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('oops', { status: 502 })),
    );
    await expect(call()).rejects.toBeInstanceOf(RetryAfterDeliveryError);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('socket hang up');
      }),
    );
    await expect(call()).rejects.toThrow('socket hang up');
  });

  it('passes the files to the receipt controller as one platform call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, result: { message_id: 3, chat: { id: -1 } } }), { status: 200 }),
      ),
    );
    const parts: { kind: string; files?: unknown[] }[] = [];
    const controller = {
      send: async (part: { kind: string; files?: unknown[] }, run: () => Promise<string | undefined>) => {
        parts.push(part);
        return run();
      },
    };
    await sendTelegramRichMediaMessage('token', { chat_id: '-1', plan }, controller as never);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.kind).toBe('telegram.sendRichMessage');
    expect(parts[0]!.files).toHaveLength(1);
  });
});

describe('routeTelegramRichMediaOrFiles', () => {
  const route = (
    overrides: Partial<Parameters<typeof routeTelegramRichMediaOrFiles>[0]>,
    richMediaSend: Parameters<typeof routeTelegramRichMediaOrFiles>[0]['richMediaSend'],
    filesDeliver: () => Promise<string | undefined>,
  ) =>
    routeTelegramRichMediaOrFiles({
      message: chat('hello **world**', [file('a.png', 'image/png')]),
      threadId: 'telegram:-100:5',
      platformId: 'telegram:-100',
      richTextEnabled: true,
      richMediaSend,
      filesDeliver,
      ...overrides,
    });

  it('sends one rich message and never touches the per-file path on success', async () => {
    const richMediaSend = vi.fn(async (_a: unknown) => ({ ok: true as const, id: '-100:11' }));
    const filesDeliver = vi.fn(async () => 'files');
    await expect(route({ replyMarkup: { inline_keyboard: [] } }, richMediaSend as never, filesDeliver)).resolves.toBe(
      '-100:11',
    );
    expect(richMediaSend).toHaveBeenCalledTimes(1);
    const sent = richMediaSend.mock.calls[0]![0] as {
      chat_id: string;
      message_thread_id?: number;
      reply_markup: unknown;
      plan: { markdown: string };
    };
    expect(sent.chat_id).toBe('-100');
    expect(sent.message_thread_id).toBe(5);
    expect(sent.reply_markup).toEqual({ inline_keyboard: [] });
    expect(sent.plan.markdown.startsWith('![](tg://photo?id=f1)\n\n')).toBe(true);
    expect(sent.plan.markdown).toContain('hello **world**');
    expect(filesDeliver).not.toHaveBeenCalled();
  });

  it('falls back to the per-file path exactly once after a definite rejection', async () => {
    const richMediaSend = vi.fn(async (_a: unknown) => ({ ok: false as const, reason: 'Bad Request: x' }));
    const filesDeliver = vi.fn(async () => 'files-id');
    await expect(route({}, richMediaSend as never, filesDeliver)).resolves.toBe('files-id');
    expect(richMediaSend).toHaveBeenCalledTimes(1);
    expect(filesDeliver).toHaveBeenCalledTimes(1);
  });

  it('propagates transient errors without falling back, so nothing is sent twice', async () => {
    const richMediaSend = vi.fn(async (_a: unknown): Promise<RichSendResult> => {
      throw new RetryAfterDeliveryError('transient 503', null);
    });
    const filesDeliver = vi.fn(async () => 'files');
    await expect(route({}, richMediaSend as never, filesDeliver)).rejects.toBeInstanceOf(RetryAfterDeliveryError);
    expect(filesDeliver).not.toHaveBeenCalled();
  });

  it('throws a dead-target error without falling back', async () => {
    const richMediaSend = vi.fn(async (_a: unknown) => ({
      ok: false as const,
      reason: 'blocked',
      dead: true as const,
    }));
    const filesDeliver = vi.fn(async () => 'files');
    await expect(route({}, richMediaSend as never, filesDeliver)).rejects.toBeInstanceOf(DeadTargetDeliveryError);
    expect(filesDeliver).not.toHaveBeenCalled();
  });

  it('uses the per-file path without calling Telegram when the message is not a candidate', async () => {
    const richMediaSend = vi.fn(async (_a: unknown) => ({ ok: true as const, id: 'x' }));
    for (const overrides of [
      { richTextEnabled: false },
      { message: chat('', [file('a.png', 'image/png')]) },
      { message: chat('hi', [file('a.zip', 'application/zip', TELEGRAM_RICH_UPLOAD_MAX_BYTES + 1)]) },
      { message: chat('x'.repeat(33000), [file('a.png', 'image/png')]) },
    ]) {
      const filesDeliver = vi.fn(async () => 'files');
      await expect(route(overrides, richMediaSend as never, filesDeliver)).resolves.toBe('files');
      expect(filesDeliver).toHaveBeenCalledTimes(1);
    }
    expect(richMediaSend).not.toHaveBeenCalled();
  });
});

describe('rich body with quoted trailing text', () => {
  it('keeps text that ends with curly quotes and a full stop intact', async () => {
    const { compileTelegramRichMarkdown } = await import('../../shared/channels/telegram-rich-message.js');
    const text = '目前只有 `field-notes.pdf`，第二份的上传记录仍显示“文件过大”。';
    const compiled = compileTelegramRichMarkdown(text);
    expect(compiled.markdown).toBe(text);
    expect(compiled.fallbackHtml).toContain('仍显示“文件过大”。');
    const plan = planTelegramRichMedia([file('a.pdf', 'application/pdf')], compiled.markdown)!;
    expect(plan.markdown.endsWith('“文件过大”。')).toBe(true);
  });
});
