import { describe, expect, it, vi, afterEach } from 'vitest';

import { DeadTargetDeliveryError, PermanentDeliveryError } from '../delivery/delivery-errors.js';
import {
  sendPlatformCallWithReceipt,
  type PlatformCallReceiptController,
  type PlatformCallPart,
} from '../../shared/channels/adapter.js';
import {
  TELEGRAM_CAPTION_LIMIT,
  decodeSentMessageId,
  decodeTelegramErrorReply,
  isTelegramOkReply,
  mediaKindForMime,
  sendTelegramComposition,
  sendTextWithDocument,
  sendTextWithImage,
  toTelegramMedia,
} from './telegram-media.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function okResponse(messageId = 44) {
  return new Response(JSON.stringify({ ok: true, result: { chat: { id: -1001 }, message_id: messageId } }), {
    status: 200,
  });
}

describe('mediaKindForMime', () => {
  it('renders images natively and everything unknown as a document', () => {
    expect(mediaKindForMime('image/jpeg', 1000)).toBe('photo');
    expect(mediaKindForMime('image/png', 1000)).toBe('photo');
    expect(mediaKindForMime('video/mp4', 1000)).toBe('video');
    expect(mediaKindForMime('audio/ogg', 1000)).toBe('audio');
    expect(mediaKindForMime('application/pdf', 1000)).toBe('document');
    expect(mediaKindForMime('application/octet-stream', 1000)).toBe('document');
    expect(mediaKindForMime(undefined, 1000)).toBe('document');
  });

  it('degrades an unrenderable image to a document rather than failing the send', () => {
    expect(mediaKindForMime('image/svg+xml', 1000)).toBe('document');
    expect(mediaKindForMime('image/jpeg', 11 * 1024 * 1024)).toBe('document');
  });
});

describe('toTelegramMedia', () => {
  const jpeg = { filename: 'stele.jpg', data: Buffer.from('jpeg-bytes'), mimeType: 'image/jpeg' };

  it('is undefined for a message with no files', () => {
    expect(toTelegramMedia({ kind: 'chat', content: { text: 'hi' } })).toBeUndefined();
    expect(toTelegramMedia({ kind: 'chat', content: { text: 'hi' }, files: [] })).toBeUndefined();
  });

  it('still finds the image when the message also carries an inline keyboard', () => {
    const media = toTelegramMedia({
      kind: 'chat',
      content: { text: 'caption', inline_keyboard: [[{ text: '懂了', callback_data: 'lhn:x' }]] },
      files: [jpeg],
    });
    expect(media).toMatchObject({ kind: 'photo', filename: 'stele.jpg', mimeType: 'image/jpeg' });
  });

  it('infers a missing MIME type from the filename', () => {
    const media = toTelegramMedia({
      kind: 'chat',
      content: { text: 'x' },
      files: [{ filename: 'map.png', data: Buffer.from('png') }],
    });
    expect(media).toMatchObject({ kind: 'photo', mimeType: 'image/png' });
  });

  it('keeps all photos in one album composition', async () => {
    const files = [jpeg, { ...jpeg, filename: 'second.jpg', data: Buffer.from('second') }];
    const media = toTelegramMedia({ kind: 'chat', files });
    const requests = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain('/sendMediaGroup');
      const form = init?.body as FormData;
      expect(form.get('message_thread_id')).toBe('8383');
      const items = JSON.parse(String(form.get('media')));
      expect(items).toHaveLength(2);
      expect(items[0].caption).toBe('本次变化');
      expect(items[1].caption).toBeUndefined();
      expect(form.get('photo0')).toBeInstanceOf(Blob);
      expect(form.get('photo1')).toBeInstanceOf(Blob);
      return Response.json({
        ok: true,
        result: [
          { chat: { id: -1001 }, message_id: 44 },
          { chat: { id: -1001 }, message_id: 45 },
        ],
      });
    });
    vi.stubGlobal('fetch', requests);
    const sendTextOnly = vi.fn();
    await expect(
      sendTelegramComposition('token', {
        chatId: '-1001',
        messageThreadId: 8383,
        media,
        text: '本次变化',
        sendTextOnly,
      }),
    ).resolves.toBe('-1001:44');
    expect(requests).toHaveBeenCalledTimes(1);
    expect(sendTextOnly).not.toHaveBeenCalled();
  });

  it('honours telegram_voice as an explicit host intent', () => {
    const media = toTelegramMedia({
      kind: 'telegram_voice',
      content: { caption: 'spoken' },
      files: [{ filename: 'reply.ogg', data: Buffer.from('ogg'), mimeType: 'audio/ogg' }],
    });
    expect(media?.kind).toBe('voice');
  });

  it('preserves eleven photos by splitting only at the platform album limit', async () => {
    const media = toTelegramMedia({
      kind: 'chat',
      files: Array.from({ length: 11 }, (_, i) => ({ filename: `map-${i}.png`, data: Buffer.from(String(i)) })),
    });
    const sentFiles: string[] = [];
    const calls = vi.fn(async (url: unknown, init?: RequestInit) => {
      const form = init?.body as FormData;
      if (String(url).endsWith('/sendMediaGroup')) {
        const items = JSON.parse(String(form.get('media')));
        expect(items).toHaveLength(10);
        for (let i = 0; i < items.length; i++) sentFiles.push((form.get(`photo${i}`) as File).name);
        return Response.json({
          ok: true,
          result: items.map((_: unknown, i: number) => ({ message_id: 100 + i, chat: { id: -1001 } })),
        });
      }
      expect(String(url)).toContain('/sendPhoto');
      sentFiles.push((form.get('photo') as File).name);
      return okResponse(110);
    });
    vi.stubGlobal('fetch', calls);
    await expect(sendTelegramComposition('token', { chatId: '-1001', media, sendTextOnly: vi.fn() })).resolves.toBe(
      '-1001:100',
    );
    expect(sentFiles).toEqual(Array.from({ length: 11 }, (_, i) => `map-${i}.png`));
    expect(calls).toHaveBeenCalledTimes(2);
  });
});

describe('sendTelegramComposition', () => {
  const media = {
    kind: 'photo' as const,
    data: Buffer.from('jpeg-bytes'),
    filename: 'stele.jpg',
    mimeType: 'image/jpeg',
  };

  it('delegates to text routing when there is no media', async () => {
    const sendTextOnly = vi.fn(async () => 'text-id');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendTelegramComposition('token', { chatId: '-1001', sendTextOnly })).resolves.toBe('text-id');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a captioned voice note as a reply that survives a deleted target', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.telegram.org/bottoken/sendVoice');
      const form = init?.body as FormData;
      expect(form.get('caption')).toBe('*表现力：*「下雪了」');
      expect(form.get('parse_mode')).toBe('Markdown');
      expect(JSON.parse(form.get('reply_parameters') as string)).toEqual({
        message_id: 77,
        allow_sending_without_reply: true,
      });
      return okResponse();
    });
    vi.stubGlobal('fetch', fetchMock);

    await sendTelegramComposition('token', {
      chatId: '-1001',
      media: { kind: 'voice', data: Buffer.from('OggS'), filename: 'voice.ogg', mimeType: 'audio/ogg' },
      text: '*表现力：*「下雪了」',
      captionParseMode: 'Markdown',
      replyToMessageId: 77,
      sendTextOnly: vi.fn(),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends one photo carrying both the caption and the keyboard', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.telegram.org/bottoken/sendPhoto');
      const form = init?.body as FormData;
      expect(form.get('chat_id')).toBe('-1001');
      expect(form.get('message_thread_id')).toBe('6721');
      expect(form.get('caption')).toBe('原题注');
      expect(JSON.parse(form.get('reply_markup') as string)).toEqual({ inline_keyboard: [['懂了']] });
      const photo = form.get('photo') as File;
      expect(photo.name).toBe('stele.jpg');
      expect(photo.type).toBe('image/jpeg');
      return okResponse();
    });
    vi.stubGlobal('fetch', fetchMock);
    const sendTextOnly = vi.fn(async () => 'must-not-be-used');

    await expect(
      sendTelegramComposition('token', {
        chatId: '-1001',
        messageThreadId: 6721,
        media,
        text: '原题注',
        captionText: '原题注',
        captionParseMode: 'Markdown',
        replyMarkup: { inline_keyboard: [['懂了']] },
        sendTextOnly,
      }),
    ).resolves.toBe('-1001:44');
    expect(sendTextOnly).not.toHaveBeenCalled();
  });

  it('counts link labels rather than long source URLs against the album caption limit', async () => {
    const album = toTelegramMedia({
      kind: 'chat',
      files: [
        { filename: 'first.png', data: Buffer.from('first') },
        { filename: 'second.png', data: Buffer.from('second') },
      ],
    });
    const text = `[暴雨预警](https://example.test/${'a'.repeat(1100)})`;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const items = JSON.parse(String((init?.body as FormData).get('media')));
      expect(items[0].caption).toBe(text);
      return Response.json({
        ok: true,
        result: [
          { chat: { id: -1001 }, message_id: 44 },
          { chat: { id: -1001 }, message_id: 45 },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const sendTextOnly = vi.fn();
    await sendTelegramComposition('token', {
      chatId: '-1001',
      media: album,
      text,
      captionParseMode: 'Markdown',
      sendTextOnly,
    });
    expect(sendTextOnly).not.toHaveBeenCalled();
  });

  it('reuses a completed album receipt when the following text delivery retries', async () => {
    const album = toTelegramMedia({
      kind: 'chat',
      files: [
        { filename: 'first.png', data: Buffer.from('first') },
        { filename: 'second.png', data: Buffer.from('second') },
      ],
    });
    const receipts = new Map<string, string | undefined>();
    const controller: PlatformCallReceiptController = {
      send: async (part, call) => {
        if (receipts.has(part.kind)) return receipts.get(part.kind);
        const result = await call();
        receipts.set(part.kind, result);
        return result;
      },
    };
    const fetchMock = vi.fn(async () =>
      Response.json({
        ok: true,
        result: [
          { chat: { id: -1001 }, message_id: 44 },
          { chat: { id: -1001 }, message_id: 45 },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const sendTextOnly = vi.fn().mockRejectedValueOnce(new Error('text failed')).mockResolvedValue('text-id');
    const args = { chatId: '-1001', media: album, text: 'x'.repeat(1025), sendTextOnly };
    await expect(sendTelegramComposition('token', args, controller)).rejects.toThrow('text failed');
    await expect(sendTelegramComposition('token', args, controller)).resolves.toBe('text-id');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends media first and returns the text id when the caption would overflow', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      expect(form.get('caption')).toBeNull();
      expect(form.get('reply_markup')).toBeNull();
      return okResponse();
    });
    vi.stubGlobal('fetch', fetchMock);
    const order: string[] = [];
    const sendTextOnly = vi.fn(async () => {
      order.push('text');
      return 'text-id';
    });

    const long = 'x'.repeat(TELEGRAM_CAPTION_LIMIT + 1);
    await expect(
      sendTelegramComposition('token', {
        chatId: '-1001',
        media,
        text: long,
        captionText: long,
        replyMarkup: { inline_keyboard: [['懂了']] },
        sendTextOnly,
      }),
    ).resolves.toBe('text-id');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['text']);
  });

  it('does not resend accepted media when the following long-text call is retried', async () => {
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
    const fetchMock = vi.fn(async () => okResponse(77));
    vi.stubGlobal('fetch', fetchMock);
    let textCalls = 0;
    let failText = true;
    const long = 'x'.repeat(TELEGRAM_CAPTION_LIMIT + 1);
    const sendTextOnly = () =>
      sendPlatformCallWithReceipt(
        receiptController,
        { kind: 'telegram.sendMessage', content: JSON.stringify({ chat_id: '-1001', text: long }) },
        async () => {
          textCalls += 1;
          if (failText) {
            failText = false;
            throw new Error('text send failed after media succeeded');
          }
          return 'text-id';
        },
      );
    const args = { chatId: '-1001', media, text: long, captionText: long, sendTextOnly };

    await expect(sendTelegramComposition('token', args, receiptController)).rejects.toThrow(
      'text send failed after media succeeded',
    );
    await expect(sendTelegramComposition('token', args, receiptController)).resolves.toBe('text-id');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(textCalls).toBe(2);
  });

  it('sends media alone when the message has no text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okResponse(45)),
    );
    const sendTextOnly = vi.fn(async () => 'unused');
    await expect(sendTelegramComposition('token', { chatId: '-1001', media, sendTextOnly })).resolves.toBe('-1001:45');
    expect(sendTextOnly).not.toHaveBeenCalled();
  });
});

describe('media send failures', () => {
  const args = {
    chat_id: '-1001',
    data: Buffer.from('jpeg'),
    filename: 'stele.jpg',
    mimeType: 'image/jpeg',
  };

  it('classifies a gone destination so the dead-target registry sees it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
            { status: 403 },
          ),
      ),
    );
    const promise = sendTextWithImage('token', args);
    await expect(promise).rejects.toBeInstanceOf(DeadTargetDeliveryError);
    await expect(promise).rejects.toThrow(/sendPhoto failed: 403/);
  });

  it('retries a captioned send once without parse_mode when Telegram refuses to parse it', async () => {
    const bodies: FormData[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(init?.body as FormData);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 35",
          }),
          { status: 400 },
        );
      }
      return okResponse(51);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      sendTextWithImage('token', {
        ...args,
        caption: 'http://192.0.2.10:3200/widget/widget_79674624d44e36d69d1f5e985e5f6f11',
        parse_mode: 'Markdown',
      }),
    ).resolves.toEqual({ id: '-1001:51' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0]!.get('parse_mode')).toBe('Markdown');
    expect(bodies[1]!.get('parse_mode')).toBeNull();
    expect(bodies[1]!.get('caption')).toBe('http://192.0.2.10:3200/widget/widget_79674624d44e36d69d1f5e985e5f6f11');
    expect((bodies[1]!.get('photo') as File).name).toBe('stele.jpg');
  });

  it('does not retry a 429 — rate limiting is the delivery backoff’s business', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests' }), { status: 429 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendTextWithImage('token', { ...args, caption: 'hi', parse_mode: 'Markdown' })).rejects.toThrow(
      /sendPhoto failed: 429/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not re-upload to a destination already classified dead', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
          { status: 403 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const promise = sendTextWithImage('token', { ...args, caption: 'hi', parse_mode: 'Markdown' });
    await expect(promise).rejects.toBeInstanceOf(DeadTargetDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  function telegramError(code: number, description: string): Response {
    return new Response(JSON.stringify({ ok: false, error_code: code, description }), { status: code });
  }

  function methodOf(url: string | URL | Request): string {
    return String(url).split('/').pop()!;
  }

  it('ends the delivery when Telegram refuses the request as invalid (400)', async () => {
    const fetchMock = vi.fn(async () => telegramError(400, 'Bad Request: file must be non-empty'));
    vi.stubGlobal('fetch', fetchMock);

    const promise = sendTextWithDocument('token', { ...args, filename: 'empty.pdf', mimeType: 'application/pdf' });
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(promise).rejects.not.toBeInstanceOf(DeadTargetDeliveryError);
    await expect(promise).rejects.toThrow(/sendDocument failed: 400/);
    await expect(promise).rejects.toMatchObject({
      reason: 'telegram-media-rejected',
      evidence: { method: 'sendDocument', errorCode: 400, description: 'Bad Request: file must be non-empty' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends the delivery when Telegram refuses the file as too large (413)', async () => {
    const fetchMock = vi.fn(async () => telegramError(413, 'Request Entity Too Large'));
    vi.stubGlobal('fetch', fetchMock);

    const promise = sendTextWithDocument('token', { ...args, filename: 'big.zip', mimeType: 'application/zip' });
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(promise).rejects.toMatchObject({ evidence: { method: 'sendDocument', errorCode: 413 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads the Bot API error_code rather than the HTTP status line', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 502, description: 'Bad Gateway' }), { status: 400 }),
      ),
    );
    await expect(
      sendTextWithDocument('token', { ...args, filename: 'a.pdf', mimeType: 'application/pdf' }),
    ).rejects.not.toBeInstanceOf(PermanentDeliveryError);
  });

  it.each([
    [429, 'Too Many Requests: retry after 5'],
    [500, 'Internal Server Error'],
    [502, 'Bad Gateway'],
    [401, 'Unauthorized'],
  ])('leaves a %i to the delivery backoff', async (code, description) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => telegramError(code, description)),
    );
    const promise = sendTextWithDocument('token', { ...args, filename: 'a.pdf', mimeType: 'application/pdf' });
    await expect(promise).rejects.not.toBeInstanceOf(PermanentDeliveryError);
    await expect(promise).rejects.toThrow(new RegExp(`sendDocument failed: ${code}`));
  });

  it('leaves a network failure to the delivery backoff', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(sendTextWithImage('token', args)).rejects.not.toBeInstanceOf(PermanentDeliveryError);
  });

  it('ends the delivery when the caption is still refused after the parse mode is dropped', async () => {
    const fetchMock = vi.fn(async () => telegramError(400, "Bad Request: can't parse entities"));
    vi.stubGlobal('fetch', fetchMock);

    const promise = sendTextWithDocument('token', {
      ...args,
      filename: 'a.pdf',
      mimeType: 'application/pdf',
      caption: 'x_y',
      parse_mode: 'Markdown',
    });
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('resends a refused image once as a file, keeping its caption and keyboard', async () => {
    const calls: Array<{ method: string; form: FormData }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ method: methodOf(url), form: init?.body as FormData });
        return methodOf(url) === 'sendPhoto'
          ? telegramError(400, 'Bad Request: PHOTO_INVALID_DIMENSIONS')
          : okResponse(61);
      }),
    );

    await expect(
      sendTextWithImage('token', { ...args, caption: '拓片', reply_markup: { inline_keyboard: [['好']] } }),
    ).resolves.toEqual({ id: '-1001:61' });
    expect(calls.map((c) => c.method)).toEqual(['sendPhoto', 'sendDocument']);
    expect((calls[1]!.form.get('document') as File).name).toBe('stele.jpg');
    expect(calls[1]!.form.get('caption')).toBe('拓片');
    expect(calls[1]!.form.get('reply_markup')).toBe(JSON.stringify({ inline_keyboard: [['好']] }));
  });

  it('ends the delivery when the image is refused as a file too', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request) =>
      telegramError(400, 'Bad Request: IMAGE_PROCESS_FAILED'),
    );
    vi.stubGlobal('fetch', fetchMock);

    const promise = sendTextWithImage('token', args);
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(promise).rejects.toMatchObject({ evidence: { method: 'sendDocument' } });
    expect(fetchMock.mock.calls.map(([url]) => methodOf(url))).toEqual(['sendPhoto', 'sendDocument']);
  });

  it('does not resend an image that is too large for any method', async () => {
    const fetchMock = vi.fn(async () => telegramError(413, 'Request Entity Too Large'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendTextWithImage('token', args)).rejects.toBeInstanceOf(PermanentDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('sendTelegramComposition when Telegram refuses a file', () => {
  function telegramError(code: number, description: string): Response {
    return new Response(JSON.stringify({ ok: false, error_code: code, description }), { status: code });
  }

  it('sends the text on its own when the file that carried it as a caption is refused', async () => {
    const fetchMock = vi.fn(async () => telegramError(413, 'Request Entity Too Large'));
    vi.stubGlobal('fetch', fetchMock);
    const sendTextOnly = vi.fn(async () => 'text-id');

    const promise = sendTelegramComposition('token', {
      chatId: '-1001',
      media: { kind: 'document', data: Buffer.from('zip'), filename: 'big.zip', mimeType: 'application/zip' },
      text: '这是压缩包',
      captionText: '这是压缩包',
      replyMarkup: { inline_keyboard: [['好']] },
      sendTextOnly,
    });
    await expect(promise).rejects.toBeInstanceOf(PermanentDeliveryError);
    expect(sendTextOnly).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing more when a refused file had no text with it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => telegramError(400, 'Bad Request: file must be non-empty')),
    );
    const sendTextOnly = vi.fn(async () => 'unused');

    await expect(
      sendTelegramComposition('token', {
        chatId: '-1001',
        media: { kind: 'document', data: Buffer.from(''), filename: 'empty.pdf', mimeType: 'application/pdf' },
        sendTextOnly,
      }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError);
    expect(sendTextOnly).not.toHaveBeenCalled();
  });

  it('still sends the later albums and the caption when one album is refused', async () => {
    const methods: string[] = [];
    let groups = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        const method = String(url).split('/').pop()!;
        methods.push(method);
        if (method === 'sendMediaGroup' && ++groups === 1) return telegramError(400, 'Bad Request: invalid media');
        if (method === 'sendMediaGroup') {
          return Response.json({
            ok: true,
            result: [
              { chat: { id: -1001 }, message_id: 90 },
              { chat: { id: -1001 }, message_id: 91 },
            ],
          });
        }
        return okResponse(92);
      }),
    );
    const photo = (i: number) => ({
      kind: 'photo' as const,
      data: Buffer.from(`p${i}`),
      filename: `p${i}.jpg`,
      mimeType: 'image/jpeg',
    });
    const sendTextOnly = vi.fn(async () => 'text-id');

    await expect(
      sendTelegramComposition('token', {
        chatId: '-1001',
        media: { kind: 'album', items: Array.from({ length: 12 }, (_, i) => photo(i)) },
        text: '本周天气',
        captionText: '本周天气',
        sendTextOnly,
      }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError);
    expect(methods).toEqual(['sendMediaGroup', 'sendMediaGroup']);
    expect(sendTextOnly).toHaveBeenCalledTimes(1);
  });
});

describe('Bot API reply decoding', () => {
  it('reads the sent message through fields of unexpected type and unknown fields', () => {
    expect(
      decodeSentMessageId({ ok: true, result: { chat: { id: -9, title: 1 }, message_id: 4, date: 'x' }, more: {} }),
    ).toBe('-9:4');
  });

  it('is null when the status or the message ids cannot be read', () => {
    expect(decodeSentMessageId({ ok: 'true', result: { chat: { id: 1 }, message_id: 2 } })).toBeNull();
    expect(decodeSentMessageId({ ok: false, result: { chat: { id: 1 }, message_id: 2 } })).toBeNull();
    expect(decodeSentMessageId({ ok: true, result: { chat: { id: 1 }, message_id: '2' } })).toBeNull();
    expect(decodeSentMessageId(null)).toBeNull();
    expect(isTelegramOkReply({ ok: 1 })).toBe(false);
    expect(isTelegramOkReply({ ok: true })).toBe(true);
  });

  it('reads an error reply field by field', () => {
    expect(decodeTelegramErrorReply({ error_code: '400', description: 'Bad Request' })).toMatchObject({
      description: 'Bad Request',
      error_code: undefined,
    });
    expect(decodeTelegramErrorReply('nope')).toBeNull();
  });

  it('sends an album whose reply carries one message of an unreadable shape as an incomplete album', async () => {
    const files = [
      { filename: 'a.jpg', data: Buffer.from('a'), mimeType: 'image/jpeg' },
      { filename: 'b.jpg', data: Buffer.from('b'), mimeType: 'image/jpeg' },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ok: true,
          result: [
            { chat: { id: -1001 }, message_id: 44 },
            { chat: 'x', message_id: 'y' },
          ],
        }),
      ),
    );
    await expect(
      sendTelegramComposition('token', {
        chatId: '-1001',
        media: toTelegramMedia({ kind: 'chat', files }),
        text: 'c',
        sendTextOnly: vi.fn(),
      }),
    ).rejects.toThrow(/incomplete album/);
  });
});
