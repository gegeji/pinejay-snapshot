import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { loadTelegramTtsConfig, ttsUnavailableReason } from './config.js';

function settingsFrom(env: Record<string, string>): HostExtensionSettings {
  return { get: (key) => env[key] || undefined, processEnv: () => ({ ...env }) };
}

describe('Telegram TTS config', () => {
  it('defaults to the Chirp 3 HD and Gemini voices and reports a host without the API key', () => {
    const config = loadTelegramTtsConfig(settingsFrom({}));

    expect(config.standard.voices).toEqual({
      zh: 'cmn-CN-Chirp3-HD-Achernar',
      ja: 'ja-JP-Chirp3-HD-Achernar',
      en: 'en-US-Chirp3-HD-Achernar',
    });
    expect(config.expressive).toMatchObject({
      model: 'gemini-3.8-flash-tts',
      location: 'global',
      voice: 'Kore',
      monthlyUsd: 4,
      priceInPerMillion: 1,
      priceOutPerMillion: 18,
      serviceAccountFile: null,
    });
    expect(config.standard.monthlyChars).toBe(1_000_000);
    expect(config.ffmpegCommand).toBe('ffmpeg');
    expect(ttsUnavailableReason(config)).toContain('GOOGLE_TTS_API_KEY');
  });

  it('reads credentials, voices and caps, ignoring a negative cap', () => {
    const config = loadTelegramTtsConfig(
      settingsFrom({
        GOOGLE_TTS_API_KEY: 'test-key',
        GOOGLE_TTS_SERVICE_ACCOUNT_FILE: 'secrets/sa.json',
        NANOCLAW_TTS_VOICE_JA: 'ja-JP-Chirp3-HD-Charon',
        NANOCLAW_TTS_EXPRESSIVE_SPEAKER_VOICES: 'Puck, Kore,Puck',
        NANOCLAW_TTS_EXPRESSIVE_MONTHLY_USD: '-1',
        NANOCLAW_TTS_STANDARD_MONTHLY_CHARS: '5000',
      }),
    );

    expect(ttsUnavailableReason(config)).toBeNull();
    expect(config.expressive.serviceAccountFile).toBe(path.resolve('secrets/sa.json'));
    expect(config.standard.voices.ja).toBe('ja-JP-Chirp3-HD-Charon');
    expect(config.expressive.speakerVoices).toEqual(['Puck', 'Kore']);
    expect(config.expressive.monthlyUsd).toBe(4);
    expect(config.standard.monthlyChars).toBe(5000);
  });
});
