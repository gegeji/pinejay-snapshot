import { describe, expect, it } from 'vitest';

import { buildCanonicalInboundEnvelope, isCanonicalInboundEnvelope, normalizeAttachment } from './canonical-message.js';

describe('canonical inbound envelope', () => {
  it('normalizes text, sender, reply, and attachment state', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: 'telegram:853', displayName: 'Wen Xia', isBot: false },
      text: 'hello',
      reply: { status: 'resolved', platformMessageId: '-100:93', sender: 'Claw', text: 'quoted', source: 'raw' },
      attachments: [{ type: 'image', status: 'available', localPath: 'inbox/m/photo.jpg', name: 'photo.jpg' }],
      diagnostics: [],
    });

    expect(envelope.schema).toBe('nanoclaw.inbound.v1');
    expect(envelope.reply?.status).toBe('resolved');
    expect(envelope.attachments[0]).toMatchObject({ status: 'available', local_path: 'inbox/m/photo.jpg' });
  });

  it('downgrades resolved replies missing a platform message id', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: 'telegram:853', displayName: 'Wen Xia', isBot: false },
      text: 'hello',
      reply: { status: 'resolved', sender: 'Claw', text: 'quoted', source: 'raw' },
    });

    expect(envelope.reply).toEqual({
      status: 'unresolved',
      platform_message_id: null,
      sender: 'Claw',
      text: 'quoted',
      reason: 'resolved reply missing platform message id',
    });
  });

  it('downgrades resolved replies with an empty platform message id', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: 'telegram:853', displayName: 'Wen Xia', isBot: false },
      text: 'hello',
      reply: { status: 'resolved', platformMessageId: '', sender: 'Claw', text: 'quoted', source: 'raw' },
    });

    expect(envelope.reply).toMatchObject({
      status: 'unresolved',
      platform_message_id: null,
      reason: 'resolved reply missing platform message id',
    });
  });

  it('preserves unavailable attachment reason', () => {
    expect(normalizeAttachment({ type: 'image', status: 'unavailable', reason: 'fetch failed' })).toMatchObject({
      type: 'image',
      status: 'unavailable',
      reason: 'fetch failed',
    });
  });

  it('defaults unknown attachment status and missing type conservatively', () => {
    expect(normalizeAttachment({ name: 'mystery.bin', status: 'cached' })).toMatchObject({
      type: 'file',
      status: 'unavailable',
      name: 'mystery.bin',
    });
  });

  it('identifies only the canonical inbound schema', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: null,
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: null, displayName: 'Wen Xia', isBot: false },
      text: 'hello',
    });

    expect(isCanonicalInboundEnvelope(envelope)).toBe(true);
    expect(isCanonicalInboundEnvelope({ schema: 'nanoclaw.inbound.v1' })).toBe(false);
    expect(isCanonicalInboundEnvelope({ schema: 'nanoclaw.inbound.v2' })).toBe(false);
    expect(isCanonicalInboundEnvelope(null)).toBe(false);
  });

  it('rejects invalid canonical attachment status', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: null,
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: null, displayName: 'Wen Xia', isBot: false },
      text: 'hello',
      attachments: [{ type: 'image', status: 'available' }],
    });

    envelope.attachments[0]!.status = 'cached' as never;
    expect(isCanonicalInboundEnvelope(envelope)).toBe(false);
  });

  it('rejects non-string diagnostics', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: null,
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: null, displayName: 'Wen Xia', isBot: false },
      text: 'hello',
      diagnostics: ['ok'],
    });

    envelope.diagnostics = ['ok', 42 as never];
    expect(isCanonicalInboundEnvelope(envelope)).toBe(false);
  });

  it('rejects resolved replies with an empty platform message id', () => {
    const envelope = buildCanonicalInboundEnvelope({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: null,
      messageId: '-100:114',
      timestamp: '2026-05-03T02:27:37.000Z',
      sender: { userId: null, displayName: 'Wen Xia', isBot: false },
      text: 'hello',
      reply: { status: 'resolved', platformMessageId: '-100:93', sender: 'Claw', text: 'quoted', source: 'raw' },
    });

    envelope.reply = {
      status: 'resolved',
      platform_message_id: '',
      sender: 'Claw',
      text: 'quoted',
      source: 'raw',
    };
    expect(isCanonicalInboundEnvelope(envelope)).toBe(false);
  });
});
