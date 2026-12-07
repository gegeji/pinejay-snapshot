import { describe, expect, it, vi } from 'vitest';

import { resolveReplyContext } from './reply-resolver.js';

describe('resolveReplyContext', () => {
  it('uses raw quoted text when present', () => {
    const lookupCache = vi.fn();
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { id: '-100:93', text: 'quoted', sender: 'Claw' },
      lookupCache,
    });
    expect(reply).toEqual({
      status: 'resolved',
      platform_message_id: '-100:93',
      sender: 'Claw',
      text: 'quoted',
      source: 'raw',
    });
    expect(lookupCache).not.toHaveBeenCalled();
  });

  it('falls back to cache when raw text is empty', () => {
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { id: '-100:93', text: '', sender: 'Unknown' },
      lookupCache: () => ({ sender: 'Claw', text: 'cached quote' }),
    });
    expect(reply).toMatchObject({ status: 'resolved', text: 'cached quote', source: 'cache', sender: 'Claw' });
  });

  it('detects topic-root empty replies', () => {
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { id: '-100:9', text: '', sender: 'Wen' },
      lookupCache: () => null,
    });
    expect(reply).toMatchObject({
      status: 'topic_root',
      platform_message_id: '-100:9',
      reason: 'Telegram supplied the topic root as reply_to_message with no quoted text',
    });
  });

  it('returns undefined when rawReply is null', () => {
    const lookupCache = vi.fn();
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: null,
      lookupCache,
    });

    expect(reply).toBeUndefined();
    expect(lookupCache).not.toHaveBeenCalled();
  });

  it('returns unresolved with id and reason when raw text is empty and cache misses', () => {
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { id: '-100:93', text: '', sender: 'Unknown' },
      lookupCache: () => null,
    });

    expect(reply).toEqual({
      status: 'unresolved',
      platform_message_id: '-100:93',
      sender: 'Unknown',
      text: null,
      reason: 'Quoted message text was not available in raw payload or local cache',
    });
  });

  it('returns unresolved when cache text is blank', () => {
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { id: '-100:93', text: '', sender: 'Unknown' },
      lookupCache: () => ({ sender: 'Claw', text: '   ' }),
    });

    expect(reply).toMatchObject({
      status: 'unresolved',
      platform_message_id: '-100:93',
      sender: 'Unknown',
      text: null,
    });
  });

  it('returns unresolved with null id when raw reply is missing id', () => {
    const lookupCache = vi.fn();
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { text: '', sender: 'Unknown' },
      lookupCache,
    });

    expect(reply).toMatchObject({
      status: 'unresolved',
      platform_message_id: null,
      sender: 'Unknown',
      text: null,
      reason: 'Quoted message text was not available in raw payload or local cache',
    });
    expect(lookupCache).not.toHaveBeenCalled();
  });

  it('returns unresolved with null id when raw reply id is blank', () => {
    const lookupCache = vi.fn();
    const reply = resolveReplyContext({
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: 'telegram:-100:9',
      rawReply: { id: '   ', text: '', sender: 'Unknown' },
      lookupCache,
    });

    expect(reply).toEqual({
      status: 'unresolved',
      platform_message_id: null,
      sender: 'Unknown',
      text: null,
      reason: 'Quoted message text was not available in raw payload or local cache',
    });
    expect(lookupCache).not.toHaveBeenCalled();
  });
});
