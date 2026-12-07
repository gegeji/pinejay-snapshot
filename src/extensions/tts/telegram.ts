import type { OutboundFile } from '../../shared/channels/adapter.js';
import { log } from '../../shared/log.js';
import { TtsAudioCache, type TtsTier } from './cache.js';
import { loadTelegramTtsConfig, ttsUnavailableReason, type TelegramTtsConfig } from './config.js';
import { voiceCaption } from './caption.js';
import { unavailableNotice, voiceReplyCopy } from './copy.js';
import { rereadKeyboard } from './reread.js';
import { createSynthesizer } from './runtime.js';
import {
  ExpressiveUnavailableError,
  type GoogleTtsSynthesizer,
  StandardBudgetExceededError,
  TtsUnavailableError,
  type SynthesisResult,
} from './synthesizer.js';
import { extractTextForTts } from './text.js';
import { normalizeTurns, type SpeechTurn } from './turns.js';

export interface TelegramTtsDelivery {
  kind: 'telegram_voice';
  content: {
    caption: string;
    inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
    reply_to?: string;
    tts: { provider: 'google'; tier: TtsTier; model: string; voice: string; cacheKey: string };
  };
  files: OutboundFile[];
}

export interface TelegramTtsDeliveryInput {
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
  kind: string;
  content: Record<string, unknown>;
  agentGroupId?: string | null;
  sessionId?: string | null;
  messageId?: string | null;
  inReplyTo?: string | null;
  replyTo?: string | null;
}

export type TtsSynthesis = Pick<GoogleTtsSynthesizer, 'standard' | 'expressive' | 'dialogue'>;

export interface TelegramTtsDeliveryDeps {
  config?: TelegramTtsConfig;
  synthesizer?: TtsSynthesis;
  cache?: TtsAudioCache;
  notify?: (text: string) => Promise<void>;
}

interface VoiceReplyIntent {
  mode: 'standard' | 'expressive';
  style: string | null;
  turns: SpeechTurn[] | null;
}

export async function maybeCreateTelegramTtsDelivery(
  input: TelegramTtsDeliveryInput,
  deps: TelegramTtsDeliveryDeps = {},
): Promise<TelegramTtsDelivery | null> {
  if (input.channelType !== 'telegram' || !input.platformId) return null;
  const intent = extractVoiceReply(input.content);
  if (!intent) return null;
  const config = deps.config ?? loadTelegramTtsConfig();

  const text = extractTextForTts(input.kind, input.content);
  if (!text) return null;
  const notify = async (notice: string): Promise<void> => {
    if (deps.notify) await deps.notify(notice);
  };

  const unavailable = ttsUnavailableReason(config);
  if (unavailable) {
    log.warn('Voice reply requested on a host without Google TTS credentials; sending text', {
      messageId: input.messageId,
    });
    await notify(unavailableNotice(unavailable));
    return null;
  }

  const cache = deps.cache ?? new TtsAudioCache(config.cacheDir);
  const synthesizer = deps.synthesizer ?? createSynthesizer(config, cache);
  let result: SynthesisResult;
  try {
    result = await synthesize(synthesizer, text, intent, notify);
  } catch (err) {
    log.warn('Telegram TTS synthesis failed; falling back to text delivery', {
      messageId: input.messageId,
      sessionId: input.sessionId,
      agentGroupId: input.agentGroupId,
      err,
    });
    if (err instanceof StandardBudgetExceededError) await notify(voiceReplyCopy('voiceReply.notice.standardBudget'));
    else if (err instanceof TtsUnavailableError) await notify(unavailableNotice(err.message));
    else await notify(voiceReplyCopy('voiceReply.notice.synthesisFailed'));
    return null;
  }

  try {
    cache.recordDelivery(result.cacheKey, {
      channelType: input.channelType,
      platformId: input.platformId,
      threadId: input.threadId,
      agentGroupId: input.agentGroupId ?? null,
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
    });
  } catch (err) {
    log.warn('Failed to record the TTS delivery in the cache metadata', { cacheKey: result.cacheKey, err });
  }
  log.info('Google TTS synthesized Telegram voice', {
    tier: result.tier,
    model: result.model,
    voice: result.voice,
    cached: result.cached,
    chars: text.length,
  });

  const replyTo = result.tier === 'expressive' ? expressiveReplyTarget(input) : null;
  return {
    kind: 'telegram_voice',
    content: {
      caption: voiceCaption(result.tier, text),
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(result.tier === 'standard' && config.expressive.serviceAccountFile
        ? { inline_keyboard: rereadKeyboard(result.cacheKey).inline_keyboard }
        : {}),
      tts: {
        provider: 'google',
        tier: result.tier,
        model: result.model,
        voice: result.voice,
        cacheKey: result.cacheKey,
      },
    },
    files: [{ filename: 'voice.ogg', data: result.audio, mimeType: 'audio/ogg' }],
  };
}

export function expressiveReplyTarget(input: TelegramTtsDeliveryInput): string | null {
  if (input.replyTo) return input.replyTo;
  const raw = input.inReplyTo;
  if (!raw || !input.platformId) return null;
  const suffix = input.agentGroupId ? `:${input.agentGroupId}` : '';
  const platformMessageId = suffix && raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
  const match = /^(-?\d+):(\d+)$/.exec(platformMessageId);
  if (!match) return null;
  const chatId = input.platformId.replace(/^telegram:/, '');
  return match[1] === chatId ? platformMessageId : null;
}

async function synthesize(
  synthesizer: TtsSynthesis,
  text: string,
  intent: VoiceReplyIntent,
  notify: (notice: string) => Promise<void>,
): Promise<SynthesisResult> {
  if (intent.mode !== 'expressive' && intent.turns === null) return synthesizer.standard(text);
  try {
    if (intent.turns) return await synthesizer.dialogue(intent.turns, intent.style);
    return await synthesizer.expressive(text, intent.style);
  } catch (err) {
    if (!(err instanceof ExpressiveUnavailableError)) throw err;
    log.info('Expressive TTS unavailable; reading in the standard voice', { reason: err.reason });
    await notify(
      err.reason === 'budget'
        ? voiceReplyCopy('voiceReply.notice.expressiveBudget')
        : voiceReplyCopy('voiceReply.notice.expressiveUnconfigured'),
    );
    return synthesizer.standard(text);
  }
}

function extractVoiceReply(content: Record<string, unknown>): VoiceReplyIntent | null {
  const raw = content.voice_reply;
  if (raw == null || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const style = typeof obj.style === 'string' && obj.style.trim() ? obj.style.trim() : null;
  const turns = normalizeTurns(obj.turns ?? obj.scene);
  return { mode: obj.mode === 'expressive' ? 'expressive' : 'standard', style, turns };
}

export { voiceCaption };
