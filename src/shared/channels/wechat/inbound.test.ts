import { describe, expect, it } from 'vitest';

import { inboundMedia, messageText, quotedMessage, weixinMessageId } from './inbound.js';
import { MessageItemType } from './protocol.js';

describe('WeChat inbound normalization', () => {
  it('uses text and voice transcripts, and labels media-only messages', () => {
    expect(messageText([{ type: MessageItemType.TEXT, text_item: { text: 'hello' } }])).toBe('hello');
    expect(messageText([{ type: MessageItemType.VOICE, voice_item: { text: '明天几点' } }])).toBe('明天几点');
    expect(messageText([{ type: MessageItemType.IMAGE, image_item: { media: {} } }])).toBe('[图片]');
    expect(messageText([{ type: MessageItemType.VOICE, voice_item: {} }])).toBe('[语音]');
    expect(
      messageText([
        { type: MessageItemType.FILE, file_item: { media: {} } },
        { type: MessageItemType.VIDEO, video_item: { media: {} } },
      ]),
    ).toBe('[文件] [视频]');
  });

  it('lists images, videos and files as attachments to fetch', () => {
    const refs = inboundMedia([
      { type: MessageItemType.TEXT, text_item: { text: 'see' } },
      { type: MessageItemType.IMAGE, image_item: { media: { encrypt_query_param: 'a' } } },
      { type: MessageItemType.FILE, file_item: { media: { encrypt_query_param: 'b' }, file_name: 'notes.pdf' } },
      { type: MessageItemType.VIDEO, video_item: { media: { encrypt_query_param: 'c' } } },
      { type: MessageItemType.VOICE, voice_item: { media: { encrypt_query_param: 'd' }, text: 'hi' } },
    ]);
    expect(refs.map((ref) => [ref.kind, ref.name])).toEqual([
      ['image', 'image'],
      ['file', 'notes.pdf'],
      ['video', 'video.mp4'],
    ]);
  });

  it('carries the quoted message of a reply', () => {
    expect(
      quotedMessage([
        { type: MessageItemType.TEXT, text_item: { text: 'yes' } },
        {
          type: MessageItemType.TEXT,
          ref_msg: {
            svr_id: '7390123456789012345',
            message_item: { type: MessageItemType.TEXT, text_item: { text: '周五开会吗' } },
          },
        },
      ]),
    ).toEqual({ id: '7390123456789012345', text: '周五开会吗' });
    expect(quotedMessage([{ type: MessageItemType.TEXT, text_item: { text: 'plain' } }])).toBeNull();
  });

  it('prefers the top-level message id and falls back to the item id', () => {
    expect(weixinMessageId({ message_id: '18446744073709551615' })).toBe('18446744073709551615');
    expect(weixinMessageId({ item_list: [{ msg_id: '42' }] })).toBe('42');
  });
});
