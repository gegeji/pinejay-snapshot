import { describe, expect, it, vi } from 'vitest';

import { aesEcbPaddedSize, decryptAesEcb, encryptAesEcb, uploadMedia } from './cdn.js';
import { WechatClient } from './client.js';
import {
  IlinkApi,
  MessageItemType,
  UploadMediaType,
  WechatApiError,
  WechatPermanentError,
  parseWeixinJson,
  type WeixinMessage,
} from './protocol.js';

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

function fakeFetch(handler: Handler) {
  const calls: { url: string; init: RequestInit | undefined; body: unknown }[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    let body: unknown = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {}
    }
    calls.push({ url, init, body });
    return handler(url, init);
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });

describe('parseWeixinJson', () => {
  it('keeps uint64 message ids exact and leaves look-alike text alone', () => {
    const parsed = parseWeixinJson(
      '{"message_id": 7390123456789012345, "note": "\\"message_id\\": 1", "seq": 9007199254740993, "item_list":[{"msg_id":18446744073709551615}]}',
    );
    expect(parsed).toMatchObject({
      message_id: '7390123456789012345',
      item_list: [{ msg_id: '18446744073709551615' }],
      note: '"message_id": 1',
      seq: expect.any(Number),
    });
  });
});

describe('reply decoding', () => {
  it('keeps the rest of a poll when one message or one field has an unexpected type', async () => {
    const reply =
      '{"ret":0,"get_updates_buf":"next","msgs":[' +
      '{"message_id":1,"from_user_id":"u1","item_list":[{"type":1,"text_item":{"text":42}},"junk",{"type":2,"image_item":{"mid_size":"big"}}]},' +
      '"not a message",' +
      '{"message_id":2,"seq":"x","from_user_id":"u2","extra":{"kept":true}}]}';
    const api = new IlinkApi({
      baseUrl: 'https://example.test',
      token: 'test-token',
      fetchImpl: async () => new Response(reply),
    });
    const updates = await api.getUpdates('cursor');
    expect(updates.get_updates_buf).toBe('next');
    expect(updates.msgs).toHaveLength(2);
    expect(updates.msgs?.[0]?.item_list).toEqual([
      { type: 1, text_item: { text: '42' } },
      { type: 2, image_item: { mid_size: undefined } },
    ]);
    expect(updates.msgs?.[1]).toMatchObject({
      message_id: '2',
      seq: undefined,
      from_user_id: 'u2',
      extra: { kept: true },
    });
  });

  it('treats a reply whose status cannot be read as a failed call', async () => {
    const api = new IlinkApi({
      baseUrl: 'https://example.test',
      token: 'test-token',
      fetchImpl: async () => new Response('{"ret":"-14","message_id":"1"}'),
    });
    await expect(api.sendMessage({ to_user_id: 'u1' })).rejects.toThrow(
      'WeChat sendMessage reply has an unexpected shape: ret',
    );
  });
});

describe('IlinkApi', () => {
  it('sends the official headers and base_info', async () => {
    const { impl, calls } = fakeFetch(() => json({ ret: 0, message_id: 1 }));
    await new IlinkApi({ token: 'tok', fetchImpl: impl }).sendMessage({ to_user_id: 'u' });
    const headers = calls[0]!.init!.headers as Record<string, string>;
    expect(headers['iLink-App-Id']).toBe('bot');
    expect(headers['iLink-App-ClientVersion']).toBe(String((2 << 16) | (4 << 8) | 10));
    expect(headers.Authorization).toBe('Bearer tok');
    expect(headers.AuthorizationType).toBe('ilink_bot_token');
    expect((calls[0]!.body as { base_info: unknown }).base_info).toMatchObject({ channel_version: '2.4.10' });
  });

  it('treats a non-zero ret or errcode from sendmessage as a failed send', async () => {
    for (const reply of [{ ret: -2, errmsg: 'bad' }, { errcode: 40001 }]) {
      const { impl } = fakeFetch(() => json(reply));
      await expect(new IlinkApi({ fetchImpl: impl }).sendMessage({})).rejects.toBeInstanceOf(WechatApiError);
    }
  });
});

describe('uploadMedia', () => {
  const data = Buffer.from('a small png body');

  it('posts the ciphertext to upload_full_url when the server gives one', async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.includes('getuploadurl')) return json({ upload_full_url: 'https://cdn.example.invalid/c2c/upload?x=1' });
      return new Response('', { status: 200, headers: { 'x-encrypted-param': 'download-param' } });
    });
    const api = new IlinkApi({ fetchImpl: impl });
    const uploaded = await uploadMedia(api, { data, toUserId: 'u', mediaType: UploadMediaType.IMAGE });
    expect(calls[1]!.url).toBe('https://cdn.example.invalid/c2c/upload?x=1');
    const sent = Buffer.from(calls[1]!.init!.body as Uint8Array);
    expect(sent.length).toBe(aesEcbPaddedSize(data.length));
    expect(decryptAesEcb(sent, uploaded.aeskey)).toEqual(data);
    expect(uploaded.downloadParam).toBe('download-param');
  });

  it('builds the upload URL from upload_param when that is all the server gives', async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.includes('getuploadurl')) return json({ upload_param: 'p/q' });
      return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dp' } });
    });
    await uploadMedia(
      new IlinkApi({ fetchImpl: impl }),
      { data, toUserId: 'u', mediaType: UploadMediaType.FILE },
      'https://cdn.example.invalid/c2c',
    );
    expect(calls[1]!.url).toMatch(
      /^https:\/\/cdn\.example\.invalid\/c2c\/upload\?encrypted_query_param=p%2Fq&filekey=[0-9a-f]{32}$/,
    );
  });

  it('is a permanent failure when neither upload field is present', async () => {
    const { impl } = fakeFetch(() => json({ thumb_upload_param: '' }));
    const err = await uploadMedia(new IlinkApi({ fetchImpl: impl }), { data, toUserId: 'u', mediaType: 1 }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(WechatPermanentError);
    expect(err.reason).toBe('wechat-upload-url-missing');
  });

  it('is a permanent failure when the CDN rejects the body, and retryable on a server error', async () => {
    const rejecting = fakeFetch((url) =>
      url.includes('getuploadurl')
        ? json({ upload_full_url: 'https://cdn.example.invalid/u' })
        : new Response('too big', { status: 413 }),
    );
    const refused = await uploadMedia(new IlinkApi({ fetchImpl: rejecting.impl }), {
      data,
      toUserId: 'u',
      mediaType: 1,
    }).catch((e) => e);
    expect(refused).toBeInstanceOf(WechatPermanentError);
    expect(refused.reason).toBe('wechat-upload-rejected');

    const failing = fakeFetch((url) =>
      url.includes('getuploadurl')
        ? json({ upload_full_url: 'https://cdn.example.invalid/u' })
        : new Response('', { status: 503 }),
    );
    const transient = await uploadMedia(new IlinkApi({ fetchImpl: failing.impl }), {
      data,
      toUserId: 'u',
      mediaType: 1,
    }).catch((e) => e);
    expect(transient).not.toBeInstanceOf(WechatPermanentError);
    expect(failing.calls.filter((c) => c.url.startsWith('https://cdn.example.invalid')).length).toBe(3);
  });
});

describe('WechatClient', () => {
  it('sends an image item with the uploaded reference and returns the server id', async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.includes('getuploadurl')) return json({ upload_full_url: 'https://cdn.example.invalid/u' });
      if (url.includes('sendmessage')) return new Response('{"ret":0,"message_id":7390123456789012345}');
      return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dp' } });
    });
    const client = new WechatClient({ token: 't', accountId: 'a', fetchImpl: impl });
    const id = await client.sendMedia('user-1', { data: Buffer.from('png'), filename: 'chart.PNG' }, 'ctx');
    expect(id).toBe('7390123456789012345');
    const msg = (calls.find((c) => c.url.includes('sendmessage'))!.body as { msg: WeixinMessage }).msg;
    expect(msg.context_token).toBe('ctx');
    expect(msg.item_list).toHaveLength(1);
    const item = msg.item_list![0]!;
    expect(item.type).toBe(MessageItemType.IMAGE);
    expect(item.image_item!.media!.encrypt_query_param).toBe('dp');
    expect(Buffer.from(item.image_item!.media!.aes_key!, 'base64').toString('utf8')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('sends other files as file items with their name and plain size', async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.includes('getuploadurl')) return json({ upload_param: 'p' });
      if (url.includes('sendmessage')) return json({ ret: 0 });
      return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dp' } });
    });
    const client = new WechatClient({ token: 't', accountId: 'a', fetchImpl: impl });
    const id = await client.sendMedia('user-1', { data: Buffer.from('%PDF-1.7'), filename: 'report.pdf' });
    expect(id).toMatch(/^pinejay-/);
    const upload = calls.find((c) => c.url.includes('getuploadurl'))!.body as { media_type: number };
    expect(upload.media_type).toBe(UploadMediaType.FILE);
    const item = (calls.find((c) => c.url.includes('sendmessage'))!.body as { msg: WeixinMessage }).msg.item_list![0]!;
    expect(item.file_item).toMatchObject({ file_name: 'report.pdf', len: '8' });
  });

  it('saves the cursor before emitting messages and remembers reply context', async () => {
    const order: string[] = [];
    let polls = 0;
    const { impl } = fakeFetch((url) => {
      if (url.includes('notify')) return json({ ret: 0 });
      polls += 1;
      if (polls === 1) {
        return new Response(
          '{"ret":0,"get_updates_buf":"cursor-2","msgs":[{"message_type":1,"message_id":7390123456789012345,"from_user_id":"u1","context_token":"ctx-1","item_list":[{"type":1,"text_item":{"text":"hi"}}]}]}',
        );
      }
      client.stop();
      return json({ ret: 0, msgs: [] });
    });
    const client = new WechatClient({ token: 't', accountId: 'a', fetchImpl: impl, sleep: async () => {} });
    client.on('message', (msg: WeixinMessage) => order.push(`message:${msg.message_id}`));
    await client.start({ loadSyncBuf: () => 'cursor-1', saveSyncBuf: (buf) => void order.push(`save:${buf}`) });
    expect(order).toEqual(['save:cursor-2', 'message:7390123456789012345']);
    expect(client.getContextToken('u1')).toBe('ctx-1');
  });

  it('reports an expired session once, pauses, and reports the restore', async () => {
    const events: string[] = [];
    const sleeps: number[] = [];
    let polls = 0;
    const { impl } = fakeFetch((url) => {
      if (url.includes('notify')) return json({ ret: 0 });
      polls += 1;
      if (polls <= 2) return json({ ret: -14, errmsg: 'session timeout' });
      if (polls === 3) return json({ ret: 0, msgs: [] });
      client.stop();
      return json({ ret: 0, msgs: [] });
    });
    const client = new WechatClient({
      token: 't',
      accountId: 'a',
      fetchImpl: impl,
      sleep: async (ms) => void sleeps.push(ms),
    });
    client.on('sessionExpired', () => events.push('expired'));
    client.on('sessionRestored', () => events.push('restored'));
    client.on('error', () => events.push('error'));
    await client.start();
    expect(events).toEqual(['expired', 'restored']);
    expect(sleeps).toEqual([60 * 60 * 1000, 60 * 60 * 1000]);
  });

  it('does not report a restore when the next poll only hits the local timeout', async () => {
    const events: string[] = [];
    let polls = 0;
    const { impl } = fakeFetch((url) => {
      if (url.includes('notify')) return json({ ret: 0 });
      polls += 1;
      if (polls === 1) return json({ ret: -14 });
      if (polls === 2) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      client.stop();
      return json({ ret: -14 });
    });
    const client = new WechatClient({ token: 't', accountId: 'a', fetchImpl: impl, sleep: async () => {} });
    client.on('sessionExpired', () => events.push('expired'));
    client.on('sessionRestored', () => events.push('restored'));
    await client.start();
    expect(events).toEqual(['expired']);
  });

  it('stops reading inbound media that passes the size limit without a declared length', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    const { impl } = fakeFetch(() => new Response(stream));
    const client = new WechatClient({ token: 't', accountId: 'a', fetchImpl: impl });
    const [ref] = WechatClient.inboundMedia({
      item_list: [
        {
          type: MessageItemType.FILE,
          file_item: { media: { encrypt_query_param: 'q', aes_key: Buffer.alloc(16).toString('base64') } },
        },
      ],
    });
    await expect(client.downloadInboundMedia(ref!)).rejects.toThrow(/above the limit/);
    expect(pulled).toBeLessThan(25);
  });

  it('decrypts inbound images with the hex key and names them by content', async () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body')]);
    const { impl, calls } = fakeFetch(() => new Response(new Uint8Array(encryptAesEcb(png, key))));
    const client = new WechatClient({
      token: 't',
      accountId: 'a',
      fetchImpl: impl,
      cdnBaseUrl: 'https://cdn.example.invalid/c2c',
    });
    const [ref] = WechatClient.inboundMedia({
      item_list: [
        {
          type: MessageItemType.IMAGE,
          image_item: { aeskey: key.toString('hex'), media: { encrypt_query_param: 'q=1' } },
        },
      ],
    });
    const media = await client.downloadInboundMedia(ref!);
    expect(calls[0]!.url).toBe('https://cdn.example.invalid/c2c/download?encrypted_query_param=q%3D1');
    expect(media).toMatchObject({ name: 'image.png', mimeType: 'image/png' });
    expect(media.data).toEqual(png);
  });
});
