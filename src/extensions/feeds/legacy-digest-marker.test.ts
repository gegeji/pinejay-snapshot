import { describe, expect, it } from 'vitest';

import type { ChannelSendContext, ChannelSendPlan } from '../../shared/contracts/host-hooks.js';
import { selectTelegramOutboundPath, telegramDirectSend } from '../../core/channels/telegram.js';
import { feedHostExtension } from './extension.js';
import { legacyDigestMarkerSendMethod } from './legacy-digest-marker.js';

const context = {} as ChannelSendContext;

function plan(content: Record<string, unknown>): ChannelSendPlan {
  return { method: 'text', kind: 'chat', content, files: [] };
}

async function mapped(content: Record<string, unknown>): Promise<Record<string, unknown>> {
  const next = await legacyDigestMarkerSendMethod.handle(plan(content), context);
  return { ...(next ?? plan(content)).content };
}

describe('legacy feed digest marker', () => {
  it('sends a queued one-message digest as a direct send with its explicit blocks', async () => {
    const blocks = [{ type: 'paragraph', text: 'item' }];
    const content = await mapped({
      text: '# Digest',
      inline_keyboard: [[{ text: '目录', callback_data: 'rr:x:directory:0' }]],
      feed_briefing_id: 7,
      feed_digest_body: true,
      telegram_rich_blocks: blocks,
    });

    expect(content).toEqual({
      text: '# Digest',
      inline_keyboard: [[{ text: '目录', callback_data: 'rr:x:directory:0' }]],
      feed_briefing_id: 7,
      telegram_direct: { blocks },
    });
    expect(selectTelegramOutboundPath({ kind: 'chat', content })).toBe('keyboard');
    expect(telegramDirectSend(content)).toEqual({ blocks });
  });

  it('sends a queued tail chunk on the direct legacy-Markdown path', async () => {
    const content = await mapped({ text: '*组B*\n2. b', feed_digest_body: true });

    expect(content).toEqual({ text: '*组B*\n2. b', telegram_direct: {} });
    expect(selectTelegramOutboundPath({ kind: 'chat', content })).toBe('keyboard');
  });

  it('leaves current rows, other rows and non-text plans alone', async () => {
    const current = plan({ text: 'x', telegram_direct: {} });
    expect(await legacyDigestMarkerSendMethod.handle(current, context)).toBeUndefined();
    expect(await legacyDigestMarkerSendMethod.handle(plan({ text: 'hello' }), context)).toBeUndefined();
    expect(
      await legacyDigestMarkerSendMethod.handle(
        { method: 'voice', kind: 'telegram_voice', content: { feed_digest_body: true }, files: [] },
        context,
      ),
    ).toBeUndefined();
  });

  it('is registered by the feeds extension for Telegram', () => {
    const registered: unknown[] = [];
    const api = new Proxy(
      { registerChannelSendMethod: (method: unknown) => registered.push(method) },
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : () => undefined) },
    );
    feedHostExtension.setup(api as never);
    expect(registered).toContain(legacyDigestMarkerSendMethod);
    expect(legacyDigestMarkerSendMethod.channelTypes).toEqual(['telegram']);
  });
});
