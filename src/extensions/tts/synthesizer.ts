import path from 'node:path';

import { log } from '../../shared/log.js';
import { concatPcm, encodeOggOpus, parseWav, type CommandRunner, type PcmAudio } from './audio.js';
import { cacheKey, type TtsAudioCache, type TtsCacheIdentity, type TtsTier } from './cache.js';
import type { TelegramTtsConfig } from './config.js';
import { readServiceAccount, type ServiceAccount } from '../../shared/credentials/google-service-account.js';
import { STANDARD_MODEL, type ExpressivePart, type GoogleTtsClient } from './google-tts.js';
import { detectLanguage, LANGUAGE_CODES, segmentTextByBytes, utf8Bytes } from './text.js';
import { assignSpeakerVoices, planTurnGaps, uniqueSpeakers, type SpeechTurn } from './turns.js';
import type { TtsUsageLedger } from './usage.js';

export const STANDARD_SEGMENT_BYTES = 4500;
export const MAX_STANDARD_SEGMENTS = 16;
export const EXPRESSIVE_SEGMENT_BYTES = 4000;
export const EXPRESSIVE_MAX_BYTES = 9000;

const DIALOGUE_ALIASES = ['A', 'B'] as const;

export class TtsUnavailableError extends Error {}
export class StandardBudgetExceededError extends Error {}
export class ExpressiveUnavailableError extends Error {
  constructor(readonly reason: 'not-configured' | 'budget') {
    super(reason === 'budget' ? 'expressive TTS monthly budget is used up' : 'expressive TTS is not configured');
  }
}

export interface SynthesisResult {
  audio: Buffer;
  cacheKey: string;
  cached: boolean;
  tier: TtsTier;
  model: string;
  voice: string;
}

export interface SynthesizerDeps {
  client: Pick<GoogleTtsClient, 'synthesizeStandard' | 'synthesizeExpressive'>;
  ledger: TtsUsageLedger;
  cache: TtsAudioCache;
  runner?: CommandRunner;
  readServiceAccount?: (file: string) => ServiceAccount;
}

interface ClipPlan {
  request: { parts: ExpressivePart[]; voice?: string; speakers?: Array<{ speaker: string; voice: string }> };
  gapBeforeSec: number;
}

export class GoogleTtsSynthesizer {
  constructor(
    private readonly config: TelegramTtsConfig,
    private readonly deps: SynthesizerDeps,
  ) {}

  async standard(text: string): Promise<SynthesisResult> {
    const apiKey = this.config.standard.apiKey;
    if (!apiKey) throw new TtsUnavailableError('GOOGLE_TTS_API_KEY is not set');
    const language = detectLanguage(text);
    const languageCode = LANGUAGE_CODES[language];
    const voice = this.config.standard.voices[language];
    let segments = segmentTextByBytes(text, STANDARD_SEGMENT_BYTES);
    if (segments.length > MAX_STANDARD_SEGMENTS) {
      log.warn('Standard TTS read only the head of an over-long text', {
        segments: segments.length,
        kept: MAX_STANDARD_SEGMENTS,
      });
      segments = segments.slice(0, MAX_STANDARD_SEGMENTS);
    }
    if (segments.length === 0) throw new Error('nothing to speak');
    const identity: TtsCacheIdentity = {
      tier: 'standard',
      model: STANDARD_MODEL,
      voice,
      languageCode,
      style: null,
      text: segments.join('\n'),
      turns: null,
    };
    const key = cacheKey(identity);
    const cached = this.deps.cache.read(key);
    if (cached) return this.result(cached, key, true, identity);

    const chars = segments.reduce((total, segment) => total + [...segment].length, 0);
    const used = this.deps.ledger.current().standard.chars;
    if (used + chars > this.config.standard.monthlyChars) {
      throw new StandardBudgetExceededError(
        `standard TTS monthly cap reached (${used} + ${chars} > ${this.config.standard.monthlyChars} chars)`,
      );
    }

    let audio: Buffer;
    if (segments.length === 1) {
      audio = await this.deps.client.synthesizeStandard(apiKey, {
        text: segments[0]!,
        voice,
        languageCode,
        encoding: 'OGG_OPUS',
      });
      this.deps.ledger.addStandard(chars);
    } else {
      const clips: PcmAudio[] = [];
      for (const segment of segments) {
        const wav = await this.deps.client.synthesizeStandard(apiKey, {
          text: segment,
          voice,
          languageCode,
          encoding: 'LINEAR16',
        });
        this.deps.ledger.addStandard([...segment].length);
        clips.push(parseWav(wav));
      }
      audio = await this.encode(concatPcm(clips), key);
    }
    this.deps.cache.write(key, audio, identity);
    return this.result(audio, key, false, identity);
  }

  async expressive(text: string, style: string | null): Promise<SynthesisResult> {
    const file = this.requireExpressive();
    const language = detectLanguage(text);
    const languageCode = LANGUAGE_CODES[language];
    const voice = this.config.expressive.voice;
    const segments = headWithinBytes(segmentTextByBytes(text, EXPRESSIVE_SEGMENT_BYTES), EXPRESSIVE_MAX_BYTES);
    if (segments.length === 0) throw new Error('nothing to speak');
    const identity: TtsCacheIdentity = {
      tier: 'expressive',
      model: this.config.expressive.model,
      voice,
      languageCode,
      style,
      text: segments.join('\n'),
      turns: null,
    };
    const plans: ClipPlan[] = segments.map((segment) => ({
      request: { parts: [{ text: segment, ...(style ? { style } : {}) }], voice },
      gapBeforeSec: 0,
    }));
    return this.runExpressive(file, identity, languageCode, plans);
  }

  async dialogue(rawTurns: readonly SpeechTurn[], style: string | null): Promise<SynthesisResult> {
    const file = this.requireExpressive();
    const turns = turnsWithinBytes(rawTurns, EXPRESSIVE_MAX_BYTES);
    if (turns.length === 0) throw new Error('nothing to speak');
    const speakers = uniqueSpeakers(turns);
    const cast = assignSpeakerVoices(speakers, this.config.expressive.speakerVoices);
    const languageCode = LANGUAGE_CODES[detectLanguage(turns.map((t) => t.text).join('\n'))];
    const identity: TtsCacheIdentity = {
      tier: 'expressive',
      model: this.config.expressive.model,
      voice: speakers.map((s) => `${s}=${cast.get(s)}`).join(','),
      languageCode,
      style,
      text: turns.map((t) => t.text).join('\n'),
      turns,
    };
    const plans =
      speakers.length === 2 ? planTwoSpeakers(turns, speakers, cast, style) : planPerTurn(turns, cast, style);
    return this.runExpressive(file, identity, languageCode, plans);
  }

  private requireExpressive(): string {
    const file = this.config.expressive.serviceAccountFile;
    if (!file) throw new ExpressiveUnavailableError('not-configured');
    return file;
  }

  private async runExpressive(
    file: string,
    identity: TtsCacheIdentity,
    languageCode: string,
    plans: ClipPlan[],
  ): Promise<SynthesisResult> {
    const key = cacheKey(identity);
    const cached = this.deps.cache.read(key);
    if (cached) return this.result(cached, key, true, identity);
    if (this.deps.ledger.current().expressive.usd >= this.config.expressive.monthlyUsd) {
      throw new ExpressiveUnavailableError('budget');
    }
    const account = (this.deps.readServiceAccount ?? readServiceAccount)(file);
    const target = { model: this.config.expressive.model, location: this.config.expressive.location };
    const prices = {
      inPerMillion: this.config.expressive.priceInPerMillion,
      outPerMillion: this.config.expressive.priceOutPerMillion,
    };
    const clips: PcmAudio[] = [];
    for (const plan of plans) {
      const result = await this.deps.client.synthesizeExpressive(account, target, { ...plan.request, languageCode });
      this.deps.ledger.addExpressive(result.usage, prices);
      clips.push(parseWav(result.wav));
    }
    const audio = await this.encode(
      concatPcm(
        clips,
        plans.map((plan) => plan.gapBeforeSec),
      ),
      key,
    );
    this.deps.cache.write(key, audio, identity);
    return this.result(audio, key, false, identity);
  }

  private encode(pcm: PcmAudio, key: string): Promise<Buffer> {
    return encodeOggOpus(pcm, {
      ffmpegCommand: this.config.ffmpegCommand,
      runner: this.deps.runner,
      workDir: path.join(this.config.cacheDir, 'tmp', `${key}-${process.pid}-${Date.now()}`),
      timeoutMs: this.config.timeoutMs,
    });
  }

  private result(audio: Buffer, key: string, cached: boolean, identity: TtsCacheIdentity): SynthesisResult {
    return { audio, cacheKey: key, cached, tier: identity.tier, model: identity.model, voice: identity.voice };
  }
}

function headWithinBytes(segments: string[], maxBytes: number): string[] {
  const kept: string[] = [];
  let total = 0;
  for (const segment of segments) {
    const bytes = utf8Bytes(segment);
    if (kept.length > 0 && total + bytes > maxBytes) break;
    kept.push(segment);
    total += bytes;
  }
  if (kept.length < segments.length) {
    log.warn('Expressive TTS read only the head of an over-long text', {
      segments: segments.length,
      kept: kept.length,
      maxBytes,
    });
  }
  return kept;
}

function turnsWithinBytes(turns: readonly SpeechTurn[], maxBytes: number): SpeechTurn[] {
  const kept: SpeechTurn[] = [];
  let total = 0;
  for (const turn of turns) {
    const bytes = utf8Bytes(turn.text);
    if (total + bytes > maxBytes) {
      if (kept.length === 0) {
        const head = headWithinBytes(segmentTextByBytes(turn.text, EXPRESSIVE_SEGMENT_BYTES), maxBytes);
        kept.push({ ...turn, text: head.join(' ') });
      }
      log.warn('Expressive TTS read only the first turns of an over-long dialogue', {
        turns: turns.length,
        kept: kept.length,
        maxBytes,
      });
      break;
    }
    kept.push(turn);
    total += bytes;
  }
  return kept;
}

function planTwoSpeakers(
  turns: readonly SpeechTurn[],
  speakers: readonly string[],
  cast: Map<string, string>,
  style: string | null,
): ClipPlan[] {
  const alias = new Map(speakers.map((speaker, i) => [speaker, DIALOGUE_ALIASES[i]!]));
  const cfg = speakers.map((speaker) => ({ speaker: alias.get(speaker)!, voice: cast.get(speaker)! }));
  const gaps = planTurnGaps(turns);
  const plans: ClipPlan[] = [];
  let current: { parts: ExpressivePart[]; bytes: number; gap: number } | null = null;
  turns.forEach((turn, turnIndex) => {
    const turnStyle = turn.style ?? style;
    segmentTextByBytes(turn.text, EXPRESSIVE_SEGMENT_BYTES).forEach((segment, segmentIndex) => {
      const bytes = utf8Bytes(segment);
      if (!current || current.bytes + bytes > EXPRESSIVE_SEGMENT_BYTES) {
        if (current) plans.push({ request: { parts: current.parts, speakers: cfg }, gapBeforeSec: current.gap });
        current = { parts: [], bytes: 0, gap: segmentIndex === 0 ? gaps[turnIndex]! : 0 };
      }
      current.parts.push({
        text: segment,
        speaker: alias.get(turn.speaker)!,
        ...(turnStyle ? { style: turnStyle } : {}),
      });
      current.bytes += bytes;
    });
  });
  const last = current as { parts: ExpressivePart[]; gap: number } | null;
  if (last) plans.push({ request: { parts: last.parts, speakers: cfg }, gapBeforeSec: last.gap });
  return plans;
}

function planPerTurn(turns: readonly SpeechTurn[], cast: Map<string, string>, style: string | null): ClipPlan[] {
  const gaps = planTurnGaps(turns);
  return turns.flatMap((turn, turnIndex) => {
    const turnStyle = turn.style ?? style;
    return segmentTextByBytes(turn.text, EXPRESSIVE_SEGMENT_BYTES).map((segment, segmentIndex) => ({
      request: {
        parts: [{ text: segment, ...(turnStyle ? { style: turnStyle } : {}) }],
        voice: cast.get(turn.speaker)!,
      },
      gapBeforeSec: segmentIndex === 0 ? gaps[turnIndex]! : 0,
    }));
  });
}
