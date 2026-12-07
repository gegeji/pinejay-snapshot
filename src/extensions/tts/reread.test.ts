import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import type { ChannelCallbackContext, InlineKeyboard } from '../../shared/contracts/channel-callback.js';
import type { OutboundMessage } from '../../shared/contracts/host-capabilities.js';
import { TtsAudioCache } from './cache.js';
import { loadTelegramTtsConfig, type TelegramTtsConfig } from './config.js';
import { createRereadCallback, RereadStateStore, type RereadDeps } from './reread.js';
import { voiceReplyCopy } from './copy.js';
import { ExpressiveUnavailableError, type SynthesisResult } from './synthesizer.js';

const REREAD_LABEL = voiceReplyCopy('voiceReply.reread.label');
const REREAD_RUNNING = voiceReplyCopy('voiceReply.reread.running');
const REREAD_DONE = voiceReplyCopy('voiceReply.reread.done');
const REREAD_BUDGET_TOAST = voiceReplyCopy('voiceReply.reread.budget');
const REREAD_FAILED_TOAST = voiceReplyCopy('voiceReply.reread.failed');

const KEY = 'c'.repeat(32);
let dir: string;
let cache: TtsAudioCache;
let config: TelegramTtsConfig;
let sent: Array<{ agentGroupId: string; sessionId: string; message: OutboundMessage }>;
let expressive: (text: string, style: string | null) => Promise<SynthesisResult>;
let spentUsd: number;

const expressiveResult: SynthesisResult = {
  audio: Buffer.from('OggS-expressive'),
  cacheKey: 'd'.repeat(32),
  cached: false,
  tier: 'expressive',
  model: 'gemini-3.8-flash-tts',
  voice: 'Kore',
};

function makeConfig(env: Record<string, string> = {}): TelegramTtsConfig {
  return loadTelegramTtsConfig({
    get: (key) =>
      (
        ({
          NANOCLAW_TTS_CACHE_DIR: dir,
          GOOGLE_TTS_API_KEY: 'test-key',
          GOOGLE_TTS_SERVICE_ACCOUNT_FILE: path.join(dir, 'sa.json'),
          ...env,
        }) as Record<string, string>
      )[key],
    processEnv: () => ({}),
  });
}

function deps(states = new RereadStateStore(path.join(dir, 'reread'), 'boot-1')): RereadDeps {
  return {
    config: () => config,
    cache: () => cache,
    synthesizer: () => ({ expressive }),
    expressiveSpentUsd: () => spentUsd,
    states,
    send: (agentGroupId, sessionId, message) => sent.push({ agentGroupId, sessionId, message }),
    run: (work) => work(),
  };
}

interface FakeContext extends ChannelCallbackContext {
  keyboards: Array<{ labels: string[]; toast?: string }>;
  toasts: string[];
}

function context(overrides: { authorized?: boolean; data?: string; messageId?: number } = {}): FakeContext {
  const keyboards: FakeContext['keyboards'] = [];
  const toasts: string[] = [];
  return {
    callback: {
      id: 'cb-1',
      from: { id: 42 },
      message: { message_id: overrides.messageId ?? 900, chat: { id: -1001 } },
      data: overrides.data ?? `tts:x:${KEY}`,
    },
    senderUserId: 'telegram:42',
    now: () => '2026-11-10T12:00:00.000Z',
    editMessageReplyMarkup: vi.fn(),
    answerCallbackQuery: vi.fn(),
    authorize: vi.fn(async () =>
      overrides.authorized === false
        ? null
        : { senderUserId: 'telegram:42', isDm: false, platformId: 'telegram:-1001' },
    ),
    isInstallOwner: () => false,
    toast: vi.fn(async (text: string) => {
      toasts.push(text);
    }),
    replaceKeyboard: vi.fn(async (kb: { inline_keyboard: InlineKeyboard }, toast?: string) => {
      keyboards.push({ labels: kb.inline_keyboard.flat().map((b) => b.text), ...(toast ? { toast } : {}) });
      expect(kb.inline_keyboard.flat().every((b) => b.callback_data === `tts:x:${KEY}`)).toBe(true);
    }),
    keyboards,
    toasts,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-reread-'));
  cache = new TtsAudioCache(dir);
  config = makeConfig();
  sent = [];
  spentUsd = 0;
  expressive = vi.fn(async () => expressiveResult);
  cache.write(KEY, Buffer.from('OggS-standard'), {
    tier: 'standard',
    model: 'chirp3-hd',
    voice: 'cmn-CN-Chirp3-HD-Achernar',
    languageCode: 'cmn-CN',
    style: null,
    text: '今天终于下雪了，我们出去走走吧。',
    turns: null,
  });
  cache.recordDelivery(KEY, {
    channelType: 'telegram',
    platformId: 'telegram:-1001',
    threadId: null,
    agentGroupId: 'ag-1',
    sessionId: 'sess-1',
    messageId: 'out-1',
  });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('expressive re-read button', () => {
  it('re-reads the cached text and queues it as a reply to the tapped note', async () => {
    const ctx = context();

    await createRereadCallback(deps()).handle(ctx);

    expect(expressive).toHaveBeenCalledWith('今天终于下雪了，我们出去走走吧。', null);
    expect(ctx.keyboards).toEqual([{ labels: [REREAD_RUNNING] }, { labels: [REREAD_DONE] }]);
    expect(sent).toHaveLength(1);
    const [{ agentGroupId, sessionId, message }] = sent;
    expect([agentGroupId, sessionId]).toEqual(['ag-1', 'sess-1']);
    expect(message).toMatchObject({
      kind: 'telegram_voice',
      channelType: 'telegram',
      platformId: 'telegram:-1001',
      threadId: null,
      files: [{ filename: 'voice.ogg', data: expressiveResult.audio }],
    });
    const content = JSON.parse(message.content) as Record<string, unknown>;
    expect(content).toMatchObject({
      caption: '*表现力：*「今天终于下雪了，我们出去走走吧。」',
      reply_to: '-1001:900',
      files: ['voice.ogg'],
    });
    expect(content.inline_keyboard).toBeUndefined();
  });

  it('returns before synthesis finishes so the Telegram poller is not held', async () => {
    let finish!: () => void;
    expressive = vi.fn(() => new Promise<SynthesisResult>((resolve) => (finish = () => resolve(expressiveResult))));
    const ctx = context();
    const { run: _awaited, ...background } = deps();

    await createRereadCallback(background).handle(ctx);

    expect(ctx.keyboards).toEqual([{ labels: [REREAD_RUNNING] }]);
    expect(sent).toHaveLength(0);
    finish();
    await vi.waitFor(() => expect(ctx.keyboards).toEqual([{ labels: [REREAD_RUNNING] }, { labels: [REREAD_DONE] }]));
    expect(sent).toHaveLength(1);
  });

  it('refuses a tapper the shared check rejects, without touching anything', async () => {
    const ctx = context({ authorized: false });
    await createRereadCallback(deps()).handle(ctx);
    expect(expressive).not.toHaveBeenCalled();
    expect(ctx.keyboards).toEqual([]);
  });

  it('only toasts once the note was re-read, including after a restart', async () => {
    const states = new RereadStateStore(path.join(dir, 'reread'), 'boot-1');
    await createRereadCallback(deps(states)).handle(context());
    const later = context();
    await createRereadCallback(deps(new RereadStateStore(path.join(dir, 'reread'), 'boot-2'))).handle(later);

    expect(later.toasts).toEqual([REREAD_DONE]);
    expect(expressive).toHaveBeenCalledTimes(1);
  });

  it('answers a second tap while the first is running without synthesizing twice', async () => {
    let release!: () => void;
    expressive = vi.fn(
      () =>
        new Promise<SynthesisResult>((resolve) => {
          release = () => resolve(expressiveResult);
        }),
    );
    const callback = createRereadCallback(deps());
    const first = callback.handle(context());
    await vi.waitFor(() => expect(expressive).toHaveBeenCalled());
    const second = context();
    await callback.handle(second);
    release();
    await first;

    expect(second.toasts).toEqual([REREAD_RUNNING]);
    expect(expressive).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });

  it('treats a running state left by an earlier Host process as retryable', async () => {
    new RereadStateStore(path.join(dir, 'reread'), 'old-boot').markRunning(`${KEY}_-1001_900`, 'then');
    await createRereadCallback(deps()).handle(context());
    expect(expressive).toHaveBeenCalledTimes(1);
  });

  it('keeps the button and explains when the monthly budget is spent', async () => {
    spentUsd = 4;
    const ctx = context();
    await createRereadCallback(deps()).handle(ctx);
    expect(ctx.toasts).toEqual([REREAD_BUDGET_TOAST]);
    expect(ctx.keyboards).toEqual([]);
    expect(expressive).not.toHaveBeenCalled();
  });

  it('restores the button after a failure and lets the next tap retry', async () => {
    expressive = vi.fn().mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValueOnce(expressiveResult);
    const callback = createRereadCallback(deps());
    const failed = context();
    await callback.handle(failed);

    expect(failed.keyboards).toEqual([
      { labels: [REREAD_RUNNING] },
      { labels: [REREAD_LABEL], toast: REREAD_FAILED_TOAST },
    ]);
    expect(sent).toEqual([]);

    const retry = context();
    await callback.handle(retry);
    expect(retry.keyboards.at(-1)).toEqual({ labels: [REREAD_DONE] });
    expect(sent).toHaveLength(1);
  });

  it('restores the button with the budget notice when the budget runs out mid-request', async () => {
    expressive = vi.fn(async () => Promise.reject(new ExpressiveUnavailableError('budget')));
    const ctx = context();
    await createRereadCallback(deps()).handle(ctx);
    expect(ctx.keyboards.at(-1)).toEqual({ labels: [REREAD_LABEL], toast: REREAD_BUDGET_TOAST });
  });

  it('fails clearly when the audio is no longer cached or was sent elsewhere', async () => {
    const missing = context({ data: `tts:x:${'e'.repeat(32)}` });
    await createRereadCallback(deps()).handle(missing);
    const otherChat = context();
    otherChat.callback.message.chat.id = -2002;
    await createRereadCallback(deps()).handle(otherChat);

    expect(missing.toasts).toEqual([REREAD_FAILED_TOAST]);
    expect(otherChat.toasts).toEqual([REREAD_FAILED_TOAST]);
    expect(expressive).not.toHaveBeenCalled();
  });
});
