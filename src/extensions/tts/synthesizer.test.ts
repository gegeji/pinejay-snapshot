import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { buildWav, encodeOggOpus, parseWav, type CommandRunner } from './audio.js';
import { TtsAudioCache } from './cache.js';
import { loadTelegramTtsConfig, type TelegramTtsConfig } from './config.js';
import type { ExpressiveRequest, StandardRequest } from './google-tts.js';
import {
  ExpressiveUnavailableError,
  GoogleTtsSynthesizer,
  StandardBudgetExceededError,
  type SynthesizerDeps,
} from './synthesizer.js';
import { utf8Bytes } from './text.js';
import { TtsUsageLedger } from './usage.js';

const RATE = 24_000;
const OGG = Buffer.from('OggS-from-google');

function wavOfSamples(samples: number): Buffer {
  return buildWav({ sampleRate: RATE, channels: 1, data: Buffer.alloc(samples * 2, 1) });
}

let dir: string;
let config: TelegramTtsConfig;
let ledger: TtsUsageLedger;
let standardCalls: StandardRequest[];
let expressiveCalls: ExpressiveRequest[];
let encodedPcmBytes: number[];

const runner: CommandRunner = async (_command, args) => {
  const input = args[args.indexOf('-i') + 1]!;
  encodedPcmBytes.push(parseWav(fs.readFileSync(input)).data.length);
  fs.writeFileSync(args[args.length - 1]!, Buffer.from('OggS-from-ffmpeg'));
  return { code: 0, stdout: '', stderr: '' };
};

function deps(): SynthesizerDeps {
  return {
    client: {
      synthesizeStandard: vi.fn(async (_key: string, req: StandardRequest) => {
        standardCalls.push(req);
        return req.encoding === 'OGG_OPUS' ? OGG : wavOfSamples(1000);
      }),
      synthesizeExpressive: vi.fn(async (_account, _target, req: ExpressiveRequest) => {
        expressiveCalls.push(req);
        return { wav: wavOfSamples(2400), usage: { promptTokens: 10, audioTokens: 100, textTokens: 0 } };
      }),
    },
    ledger,
    cache: new TtsAudioCache(dir),
    runner,
    readServiceAccount: () => ({ projectId: 'p', clientEmail: 'e', privateKey: 'k', tokenUri: 'u' }),
  };
}

function makeConfig(env: Record<string, string>): TelegramTtsConfig {
  return loadTelegramTtsConfig({
    get: (key) => ({ NANOCLAW_TTS_CACHE_DIR: dir, GOOGLE_TTS_API_KEY: 'test-key', ...env })[key],
    processEnv: () => ({}),
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-synth-'));
  config = makeConfig({ GOOGLE_TTS_SERVICE_ACCOUNT_FILE: path.join(dir, 'sa.json') });
  ledger = new TtsUsageLedger(path.join(dir, 'data'), 'UTC', () => new Date('2026-11-10T12:00:00Z'));
  standardCalls = [];
  expressiveCalls = [];
  encodedPcmBytes = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('standard tier', () => {
  it('asks for Ogg/Opus directly for one segment, counts characters and serves a repeat from the cache', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());

    const first = await synth.standard('今天天气很好。');
    const second = await synth.standard('今天天气很好。');

    expect(standardCalls).toEqual([
      { text: '今天天气很好。', voice: 'cmn-CN-Chirp3-HD-Achernar', languageCode: 'cmn-CN', encoding: 'OGG_OPUS' },
    ]);
    expect(first).toMatchObject({ audio: OGG, cached: false, tier: 'standard' });
    expect(second).toMatchObject({ audio: OGG, cached: true, cacheKey: first.cacheKey });
    expect(encodedPcmBytes).toEqual([]);
    expect(ledger.current().standard).toEqual({ chars: 7, requests: 1 });
    expect(new TtsAudioCache(dir).metadata(first.cacheKey)).toMatchObject({ tier: 'standard', text: '今天天气很好。' });
  });

  it('splits long text under the byte limit, asks for PCM and encodes the joined audio once', async () => {
    const text = '这是一个用来测试分段的句子。'.repeat(200);
    const synth = new GoogleTtsSynthesizer(config, deps());

    await synth.standard(text);

    expect(standardCalls.length).toBeGreaterThan(1);
    for (const call of standardCalls) {
      expect(call.encoding).toBe('LINEAR16');
      expect(utf8Bytes(call.text)).toBeLessThanOrEqual(4500);
    }
    expect(standardCalls.map((c) => c.text).join('')).toBe(text);
    expect(encodedPcmBytes).toEqual([standardCalls.length * 1000 * 2]);
  });

  it('uses the Japanese and English voices by language', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());
    await synth.standard('こんにちは、元気ですか。');
    await synth.standard('Hello there.');
    expect(standardCalls.map((c) => [c.languageCode, c.voice])).toEqual([
      ['ja-JP', 'ja-JP-Chirp3-HD-Achernar'],
      ['en-US', 'en-US-Chirp3-HD-Achernar'],
    ]);
  });

  it('refuses before calling Google once the monthly character cap would be passed', async () => {
    const capped = makeConfig({ NANOCLAW_TTS_STANDARD_MONTHLY_CHARS: '10' });
    ledger.addStandard(8);
    const synth = new GoogleTtsSynthesizer(capped, deps());

    await expect(synth.standard('Hello there.')).rejects.toBeInstanceOf(StandardBudgetExceededError);
    expect(standardCalls).toEqual([]);
  });
});

describe('expressive tier', () => {
  it('is unavailable without a service account', async () => {
    const synth = new GoogleTtsSynthesizer(makeConfig({}), deps());
    await expect(synth.expressive('hi', null)).rejects.toMatchObject({ reason: 'not-configured' });
  });

  it('is unavailable once the monthly budget is spent', async () => {
    ledger.addExpressive(
      { promptTokens: 0, audioTokens: 250_000, textTokens: 0 },
      { inPerMillion: 1, outPerMillion: 18 },
    );
    const synth = new GoogleTtsSynthesizer(config, deps());
    const failure = synth.expressive('hi', null);
    await expect(failure).rejects.toBeInstanceOf(ExpressiveUnavailableError);
    await expect(failure).rejects.toMatchObject({ reason: 'budget' });
    expect(expressiveCalls).toEqual([]);
  });

  it('sends the style as metadata, records the token cost and encodes the WAV', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());

    const result = await synth.expressive('今天终于下雪了。', '轻声，带着惊喜');

    expect(expressiveCalls).toEqual([
      {
        parts: [{ text: '今天终于下雪了。', style: '轻声，带着惊喜' }],
        voice: 'Kore',
        languageCode: 'cmn-CN',
      },
    ]);
    expect(result).toMatchObject({ tier: 'expressive', model: 'gemini-3.8-flash-tts', voice: 'Kore', cached: false });
    expect(encodedPcmBytes).toEqual([4800]);
    const usage = ledger.current().expressive;
    expect(usage).toMatchObject({ promptTokens: 10, audioTokens: 100, requests: 1 });
    expect(usage.usd).toBeCloseTo((10 * 1 + 100 * 18) / 1_000_000);
  });

  it('reads only the head of a text past the single-request length cap', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());
    await synth.expressive('这是一个很长的句子，用来测试长度上限。'.repeat(300), null);
    const sent = expressiveCalls.reduce((total, call) => total + utf8Bytes(call.parts[0]!.text), 0);
    expect(sent).toBeLessThanOrEqual(9000);
    expect(sent).toBeGreaterThan(4000);
  });
});

describe('dialogues', () => {
  it('uses native two-speaker synthesis with a distinct voice per speaker', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());

    await synth.dialogue(
      [
        { speaker: '老师', text: '这是什么？', style: 'curious' },
        { speaker: '学生', text: '是黄瓜！' },
        { speaker: '老师', text: '对了。' },
      ],
      'warm',
    );

    expect(expressiveCalls).toHaveLength(1);
    const [call] = expressiveCalls;
    expect(call!.parts).toEqual([
      { text: '这是什么？', speaker: 'A', style: 'curious' },
      { text: '是黄瓜！', speaker: 'B', style: 'warm' },
      { text: '对了。', speaker: 'A', style: 'warm' },
    ]);
    expect(call!.speakers!.map((s) => s.speaker)).toEqual(['A', 'B']);
    expect(new Set(call!.speakers!.map((s) => s.voice)).size).toBe(2);
    expect(call!.voice).toBeUndefined();
  });

  it('reads each line of a three-speaker dialogue in its speaker voice and pauses between them', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());

    await synth.dialogue(
      [
        { speaker: 'narrator', text: 'One morning.' },
        { speaker: 'Ann', text: 'Hello!' },
        { speaker: 'Ann', text: 'Anyone home?' },
        { speaker: 'Bo', text: 'Yes.' },
      ],
      null,
    );

    expect(expressiveCalls).toHaveLength(4);
    for (const call of expressiveCalls) {
      expect(call.speakers).toBeUndefined();
      expect(call.parts).toHaveLength(1);
    }
    const voices = expressiveCalls.map((c) => c.voice);
    expect(voices[1]).toBe(voices[2]);
    expect(new Set([voices[0], voices[1], voices[3]]).size).toBe(3);
    const gapSamples = Math.round(0.35 * RATE) * 2 + Math.round(0.15 * RATE);
    expect(encodedPcmBytes).toEqual([(4 * 2400 + gapSamples) * 2]);
  });

  it('casts the same label to the same voice across dialogues', async () => {
    const synth = new GoogleTtsSynthesizer(config, deps());
    await synth.dialogue(
      [
        { speaker: 'Ann', text: 'One.' },
        { speaker: 'Bo', text: 'Two.' },
        { speaker: 'Cy', text: 'Three.' },
      ],
      null,
    );
    await synth.dialogue(
      [
        { speaker: 'Ann', text: 'Four.' },
        { speaker: 'Dee', text: 'Five.' },
        { speaker: 'Eve', text: 'Six.' },
      ],
      null,
    );
    expect(expressiveCalls[3]!.voice).toBe(expressiveCalls[0]!.voice);
  });
});

const ffmpegAvailable = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes(
  'libopus',
);

describe('ffmpeg encoding', () => {
  it.skipIf(!ffmpegAvailable)('turns joined PCM into an Ogg/Opus file', async () => {
    const samples = Buffer.alloc(RATE * 2);
    for (let i = 0; i < RATE; i++)
      samples.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / RATE)), i * 2);
    const ogg = await encodeOggOpus(
      { sampleRate: RATE, channels: 1, data: samples },
      { ffmpegCommand: 'ffmpeg', workDir: path.join(dir, 'encode'), timeoutMs: 30_000 },
    );
    expect(ogg.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(ogg.includes(Buffer.from('OpusHead'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'encode'))).toBe(false);
  });
});
