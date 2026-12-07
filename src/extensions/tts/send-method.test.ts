import { beforeEach, describe, expect, it, vi } from 'vitest';

const maybeCreateTelegramTtsDelivery = vi.hoisted(() => vi.fn());
vi.mock('./telegram.js', () => ({ maybeCreateTelegramTtsDelivery }));

import type { ChannelSendContext, ChannelSendPlan } from '../../shared/contracts/host-hooks.js';
import { telegramVoiceSendMethod } from './send-method.js';

function context(overrides: Partial<ChannelSendContext> = {}): ChannelSendContext {
  return {
    agentGroupId: 'g',
    sessionId: 's',
    messageId: 'out-1',
    channelType: 'telegram',
    platformId: 'telegram:1',
    threadId: null,
    controlsOnFinalPart: false,
    sendNotice: vi.fn(async () => {}),
    ...overrides,
  };
}

const textPlan: ChannelSendPlan = { method: 'text', kind: 'chat', content: { text: 'hello' }, files: [] };

beforeEach(() => {
  maybeCreateTelegramTtsDelivery.mockReset();
});

describe('telegram voice send method', () => {
  it('replaces the text with the voice note and passes notices and the reply target through', async () => {
    const voiceFile = { filename: 'voice.ogg', data: Buffer.from('ogg'), mimeType: 'audio/ogg' };
    maybeCreateTelegramTtsDelivery.mockImplementation(async (_input, deps) => {
      await deps.notify('本月表现力额度已用完，改用标准音色');
      return {
        kind: 'telegram_voice',
        content: { caption: '「hello」', tts: { provider: 'test' } },
        files: [voiceFile],
      };
    });
    const ctx = context({ inReplyTo: '1:2:g' });

    const plan = await telegramVoiceSendMethod.handle(textPlan, ctx);

    expect(ctx.sendNotice).toHaveBeenCalledWith('本月表现力额度已用完，改用标准音色');
    expect(maybeCreateTelegramTtsDelivery.mock.calls[0]![0]).toMatchObject({
      agentGroupId: 'g',
      sessionId: 's',
      messageId: 'out-1',
      inReplyTo: '1:2:g',
    });
    expect(plan).toEqual({
      method: 'voice',
      kind: 'telegram_voice',
      content: { caption: '「hello」', tts: { provider: 'test' } },
      files: [voiceFile],
    });
  });

  it('reads the text without the keyboard that rides on the final part', async () => {
    maybeCreateTelegramTtsDelivery.mockResolvedValue(null);
    await telegramVoiceSendMethod.handle(
      { ...textPlan, content: { text: 'hello', inline_keyboard: [[]] } },
      context({ controlsOnFinalPart: true }),
    );
    expect(maybeCreateTelegramTtsDelivery.mock.calls[0]![0].content).toEqual({ text: 'hello' });
  });

  it('keeps the text plan when synthesis fails or a notice cannot be sent', async () => {
    maybeCreateTelegramTtsDelivery.mockImplementation(async (_input, deps) => {
      await deps.notify('⚠️ 语音合成失败，改为发送文字。');
      throw new Error('unexpected');
    });
    const ctx = context({ sendNotice: vi.fn(async () => Promise.reject(new Error('offline'))) });
    expect(await telegramVoiceSendMethod.handle(textPlan, ctx)).toBeUndefined();
  });

  it('leaves plans another method already changed alone', async () => {
    expect(await telegramVoiceSendMethod.handle({ ...textPlan, method: 'voice' }, context())).toBeUndefined();
    expect(maybeCreateTelegramTtsDelivery).not.toHaveBeenCalled();
  });
});
