import path from 'node:path';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { ttsHost } from './host-context.js';
import { voiceReplyCopy } from './copy.js';

export type TtsLanguage = 'zh' | 'ja' | 'en';

export const DEFAULT_STANDARD_VOICES: Readonly<Record<TtsLanguage, string>> = {
  zh: 'cmn-CN-Chirp3-HD-Achernar',
  ja: 'ja-JP-Chirp3-HD-Achernar',
  en: 'en-US-Chirp3-HD-Achernar',
};

export const DEFAULT_SPEAKER_VOICES: readonly string[] = ['Kore', 'Charon', 'Aoede', 'Puck', 'Leda', 'Fenrir'];

export interface StandardTierConfig {
  apiKey: string | null;
  voices: Record<TtsLanguage, string>;
  monthlyChars: number;
}

export interface ExpressiveTierConfig {
  serviceAccountFile: string | null;
  model: string;
  location: string;
  voice: string;
  speakerVoices: string[];
  monthlyUsd: number;
  priceInPerMillion: number;
  priceOutPerMillion: number;
}

export interface TelegramTtsConfig {
  cacheDir: string;
  ffmpegCommand: string;
  timeoutMs: number;
  egressProxy: string | undefined;
  standard: StandardTierConfig;
  expressive: ExpressiveTierConfig;
}

export function loadTelegramTtsConfig(settings: HostExtensionSettings = ttsHost.get().settings): TelegramTtsConfig {
  const read = (key: string): string | undefined => {
    const value = settings.get(key)?.trim();
    return value ? value : undefined;
  };
  const serviceAccountFile = read('GOOGLE_TTS_SERVICE_ACCOUNT_FILE');
  return {
    cacheDir: path.resolve(read('NANOCLAW_TTS_CACHE_DIR') || path.join('cache', 'tts')),
    ffmpegCommand: read('NANOCLAW_TTS_FFMPEG') || 'ffmpeg',
    timeoutMs: parseIntRange(read('NANOCLAW_TTS_TIMEOUT_MS'), 300_000, 5_000, 1_800_000),
    egressProxy: read('NANOCLAW_AI_EGRESS_PROXY'),
    standard: {
      apiKey: read('GOOGLE_TTS_API_KEY') ?? null,
      voices: {
        zh: read('NANOCLAW_TTS_VOICE_ZH') || DEFAULT_STANDARD_VOICES.zh,
        ja: read('NANOCLAW_TTS_VOICE_JA') || DEFAULT_STANDARD_VOICES.ja,
        en: read('NANOCLAW_TTS_VOICE_EN') || DEFAULT_STANDARD_VOICES.en,
      },
      monthlyChars: parseNumber(read('NANOCLAW_TTS_STANDARD_MONTHLY_CHARS'), 1_000_000),
    },
    expressive: {
      serviceAccountFile: serviceAccountFile ? path.resolve(serviceAccountFile) : null,
      model: read('NANOCLAW_TTS_EXPRESSIVE_MODEL') || 'gemini-3.8-flash-tts',
      location: read('NANOCLAW_TTS_EXPRESSIVE_LOCATION') || 'global',
      voice: read('NANOCLAW_TTS_EXPRESSIVE_VOICE') || 'Kore',
      speakerVoices: parseList(read('NANOCLAW_TTS_EXPRESSIVE_SPEAKER_VOICES')) ?? [...DEFAULT_SPEAKER_VOICES],
      monthlyUsd: parseNumber(read('NANOCLAW_TTS_EXPRESSIVE_MONTHLY_USD'), 4),
      priceInPerMillion: parseNumber(read('NANOCLAW_TTS_EXPRESSIVE_PRICE_IN_PER_M'), 1),
      priceOutPerMillion: parseNumber(read('NANOCLAW_TTS_EXPRESSIVE_PRICE_OUT_PER_M'), 18),
    },
  };
}

export function ttsUnavailableReason(config: TelegramTtsConfig): string | null {
  if (!config.standard.apiKey) return voiceReplyCopy('voiceReply.reason.missingApiKey');
  return null;
}

function parseIntRange(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function parseNumber(raw: string | undefined, fallback: number): number {
  const value = Number.parseFloat(raw ?? '');
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseList(raw: string | undefined): string[] | null {
  const values = (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? [...new Set(values)] : null;
}
