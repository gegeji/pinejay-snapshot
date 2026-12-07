import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { TtsAudioCache, type TtsTier } from './cache.js';
import { loadTelegramTtsConfig, type TelegramTtsConfig } from './config.js';
import { ExpressiveUnavailableError, StandardBudgetExceededError, type SynthesisResult } from './synthesizer.js';
import {
  maybeCreateTelegramTtsDelivery,
  voiceCaption,
  type TelegramTtsDeliveryInput,
  type TtsSynthesis,
} from './telegram.js';
import { voiceReplyCopy } from './copy.js';

const EXPRESSIVE_BUDGET_NOTICE = voiceReplyCopy('voiceReply.notice.expressiveBudget');
const STANDARD_BUDGET_NOTICE = voiceReplyCopy('voiceReply.notice.standardBudget');
const SYNTHESIS_FAILED_NOTICE = voiceReplyCopy('voiceReply.notice.synthesisFailed');

let dir: string;
let cache: TtsAudioCache;
let notices: string[];

function config(env: Record<string, string> = {}): TelegramTtsConfig {
  return loadTelegramTtsConfig({
    get: (key) => ({ NANOCLAW_TTS_CACHE_DIR: dir, GOOGLE_TTS_API_KEY: 'test-key', ...env })[key],
    processEnv: () => ({}),
  });
}

function result(tier: TtsTier, key = 'a'.repeat(32)): SynthesisResult {
  return { audio: Buffer.from('OggS'), cacheKey: key, cached: false, tier, model: `${tier}-model`, voice: 'v' };
}

function synth(overrides: Partial<TtsSynthesis> = {}): TtsSynthesis & Record<string, ReturnType<typeof vi.fn>> {
  return {
    standard: vi.fn(async () => result('standard')),
    expressive: vi.fn(async () => result('expressive')),
    dialogue: vi.fn(async () => result('expressive')),
    ...overrides,
  } as TtsSynthesis & Record<string, ReturnType<typeof vi.fn>>;
}

function input(
  content: Record<string, unknown>,
  extra: Partial<TelegramTtsDeliveryInput> = {},
): TelegramTtsDeliveryInput {
  return {
    channelType: 'telegram',
    platformId: 'telegram:-1001',
    threadId: null,
    kind: 'chat',
    content,
    agentGroupId: 'ag-1',
    sessionId: 'sess-1',
    messageId: 'out-1',
    inReplyTo: '-1001:77:ag-1',
    ...extra,
  };
}

async function run(content: Record<string, unknown>, s: TtsSynthesis, cfg = config(), extra = {}) {
  return maybeCreateTelegramTtsDelivery(input(content, extra), {
    config: cfg,
    synthesizer: s,
    cache,
    notify: async (text) => {
      notices.push(text);
    },
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-telegram-'));
  cache = new TtsAudioCache(dir);
  notices = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('trigger rules', () => {
  it('reads an explicit request without a mode in the standard voice', async () => {
    const s = synth();
    const voice = await run({ text: 'hello there', voice_reply: { style: 'dramatic' } }, s);

    expect(s.standard).toHaveBeenCalledWith('hello there');
    expect(s.expressive).not.toHaveBeenCalled();
    expect(voice?.content).toEqual({
      caption: '「hello there」',
      tts: { provider: 'google', tier: 'standard', model: 'standard-model', voice: 'v', cacheKey: 'a'.repeat(32) },
    });
    expect(voice?.files[0]).toMatchObject({ mimeType: 'audio/ogg' });
  });

  it('offers the expressive re-read button under standard notes only when that tier is configured', async () => {
    const withSa = config({ GOOGLE_TTS_SERVICE_ACCOUNT_FILE: '/tmp/sa.json' });
    const standard = await run({ text: 'hello there', voice_reply: {} }, synth(), withSa);
    expect(standard?.content.inline_keyboard).toEqual([
      [{ text: '使用“表现力”模式重新朗读', callback_data: `tts:x:${'a'.repeat(32)}` }],
    ]);
    const expressive = await run({ text: 'hi', voice_reply: { mode: 'expressive' } }, synth(), withSa);
    expect(expressive?.content.inline_keyboard).toBeUndefined();
  });

  it('uses the expressive tier only for mode "expressive" and replies to the request', async () => {
    const s = synth();
    const voice = await run({ text: '下雪了。', voice_reply: { mode: 'expressive', style: '轻声' } }, s);

    expect(s.expressive).toHaveBeenCalledWith('下雪了。', '轻声');
    expect(s.standard).not.toHaveBeenCalled();
    expect(voice?.content.caption).toBe('*表现力：*「下雪了。」');
    expect(voice?.content.reply_to).toBe('-1001:77');
  });

  it('always reads dialogue turns expressively', async () => {
    const s = synth();
    const turns = [
      { speaker: 'A', text: 'Hi.' },
      { speaker: 'B', text: 'Hello.' },
    ];
    await run({ text: 'Hi.\nHello.', voice_reply: { turns } }, s);
    expect(s.dialogue).toHaveBeenCalledWith(turns, null);
  });

  it('keeps a message without voice_reply as text, whatever the retired auto-voice keys say', async () => {
    const s = synth();
    const retired = config({ NANOCLAW_TTS_ENABLED: '1', NANOCLAW_TTS_TELEGRAM_TARGETS: '*' });

    expect(await run({ text: 'plain reply' }, s, retired)).toBeNull();
    expect(await run({ text: 'plain reply' }, s)).toBeNull();
    expect(s.standard).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('never speaks a message that keeps its own keyboard or is not chat', async () => {
    const s = synth();
    expect(await run({ text: 'pick one', voice_reply: {}, inline_keyboard: [[]] }, s)).toBeNull();
    expect(await run({ text: 'edit', voice_reply: {}, operation: 'edit' }, s)).toBeNull();
    expect(s.standard).not.toHaveBeenCalled();
  });

  it('does not reply across chats', async () => {
    const voice = await run({ text: 'hi', voice_reply: { mode: 'expressive' } }, synth(), config(), {
      inReplyTo: '-3003:77:ag-1',
    });
    expect(voice?.content.reply_to).toBeUndefined();
  });

  it('replies to an explicit target when one is given', async () => {
    const voice = await run({ text: 'hi', voice_reply: { mode: 'expressive' } }, synth(), config(), {
      replyTo: '-1001:500',
    });
    expect(voice?.content.reply_to).toBe('-1001:500');
  });
});

describe('fallbacks', () => {
  it('reads in the standard voice after a notice when the expressive budget is spent', async () => {
    const s = synth({ expressive: vi.fn(async () => Promise.reject(new ExpressiveUnavailableError('budget'))) });
    const voice = await run({ text: 'hi', voice_reply: { mode: 'expressive' } }, s);

    expect(notices).toEqual([EXPRESSIVE_BUDGET_NOTICE]);
    expect(s.standard).toHaveBeenCalledWith('hi');
    expect(voice?.content.caption).toBe('「hi」');
    expect(voice?.content.reply_to).toBeUndefined();
  });

  it('tells an explicit request why, then sends text, when the host has no credentials', async () => {
    const s = synth();
    const noKey = config({ GOOGLE_TTS_API_KEY: '' });

    expect(await run({ text: 'hi', voice_reply: {} }, s, noKey)).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('语音回复不可用');
    expect(notices[0]).toContain('GOOGLE_TTS_API_KEY');
    expect(s.standard).not.toHaveBeenCalled();
  });

  it('explains a spent standard budget or a failed synthesis to the request', async () => {
    const overBudget = synth({ standard: vi.fn(async () => Promise.reject(new StandardBudgetExceededError('cap'))) });
    expect(await run({ text: 'hi', voice_reply: {} }, overBudget)).toBeNull();
    const broken = synth({ standard: vi.fn(async () => Promise.reject(new Error('HTTP 500'))) });
    expect(await run({ text: 'hi', voice_reply: {} }, broken)).toBeNull();
    expect(notices).toEqual([STANDARD_BUDGET_NOTICE, SYNTHESIS_FAILED_NOTICE]);
  });
});

describe('caption and cache record', () => {
  it('shows the first 25 characters with an ellipsis only when cut', () => {
    expect(voiceCaption('standard', '短句。')).toBe('「短句。」');
    const long = '一二三四五六七八九十'.repeat(3);
    expect(voiceCaption('standard', long)).toBe(`「${long.slice(0, 25)}…」`);
    expect(voiceCaption('expressive', long)).toBe(`*表现力：*「${long.slice(0, 25)}…」`);
    expect(voiceCaption('standard', long)).not.toContain('·');
  });

  it('records where the audio was delivered next to its text', async () => {
    const key = 'b'.repeat(32);
    cache.write(key, Buffer.from('OggS'), {
      tier: 'standard',
      model: 'm',
      voice: 'v',
      languageCode: 'en-US',
      style: null,
      text: 'hello there',
      turns: null,
    });
    await run(
      { text: 'hello there', voice_reply: {} },
      synth({ standard: vi.fn(async () => result('standard', key)) }),
    );

    expect(cache.metadata(key)).toMatchObject({
      text: 'hello there',
      tier: 'standard',
      deliveries: [
        {
          channelType: 'telegram',
          platformId: 'telegram:-1001',
          threadId: null,
          agentGroupId: 'ag-1',
          sessionId: 'sess-1',
          messageId: 'out-1',
        },
      ],
    });
  });
});
