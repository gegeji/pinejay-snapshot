import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import type { BilibiliAudioSource } from './bilibili-audio.js';
import { GeminiTranscriptionEngine, transcriptFiles } from './engine.js';
import type { GeminiFetch } from './gemini-client.js';
import type { CommandRunner } from './util/run-command.js';

let tmpDir: string;
let accountFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-engine-'));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  accountFile = path.join(tmpDir, 'account.json');
  fs.writeFileSync(
    accountFile,
    JSON.stringify({
      project_id: 'demo-project',
      client_email: 'demo@example.invalid',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://oauth2.example.invalid/token',
    }),
  );
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function settings(values: Record<string, string | undefined>): HostExtensionSettings {
  return { get: (key) => values[key], processEnv: () => ({}) };
}

const configured = () => settings({ GOOGLE_TTS_SERVICE_ACCOUNT_FILE: accountFile });

const youtube = {
  platform: 'youtube' as const,
  videoId: 'TTCDLykCk5I',
  canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
};
const bilibiliVideo = {
  platform: 'bilibili' as const,
  videoId: 'BV1xx411c7mD',
  canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
};

type RequestBody = { contents: Array<{ parts: Array<Record<string, unknown>> }> };

function geminiFetch(answers: Array<() => Response>) {
  const bodies: RequestBody[] = [];
  const fetchFn = vi.fn<GeminiFetch>(async (url, init) => {
    if (url.startsWith('https://oauth2.example.invalid'))
      return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 3600 }), { status: 200 });
    bodies.push(JSON.parse(init.body) as RequestBody);
    const answer = answers.shift();
    if (!answer) throw new Error('unexpected Gemini call');
    return answer();
  });
  return { fetchFn, bodies };
}

const text = (value: string) => () =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: value }] }, finishReason: 'STOP' }] }), {
    status: 200,
  });
const refusal = (message: string) => () => new Response(JSON.stringify({ error: { message } }), { status: 400 });

describe('GeminiTranscriptionEngine', () => {
  it('names the missing service account instead of starting', () => {
    expect(new GeminiTranscriptionEngine(settings({})).unavailableReason()).toMatch(
      /GOOGLE_TTS_SERVICE_ACCOUNT_FILE is not set/,
    );
    expect(
      new GeminiTranscriptionEngine(
        settings({ GOOGLE_TTS_SERVICE_ACCOUNT_FILE: path.join(tmpDir, 'none.json') }),
      ).unavailableReason(),
    ).toMatch(/does not exist/);
    expect(new GeminiTranscriptionEngine(configured()).unavailableReason()).toBeNull();
  });

  it('uses the configured model, defaulting to Flash-Lite', () => {
    expect(new GeminiTranscriptionEngine(settings({})).model()).toBe('gemini-3.1-flash-lite');
    expect(new GeminiTranscriptionEngine(settings({ NANOCLAW_TRANSCRIPTION_MODEL: 'gemini-3.8-flash' })).model()).toBe(
      'gemini-3.8-flash',
    );
  });

  it('probes the length at the limit, then transcribes a YouTube video in ten-minute windows', async () => {
    const { fetchFn, bodies } = geminiFetch([
      refusal('start_offset (5400s) is at or after the end of the media (740.5s).'),
      text('[00:03] first'),
      text('[10:05] second'),
    ]);
    const engine = new GeminiTranscriptionEngine(configured(), { fetch: fetchFn });
    const progress = vi.fn();

    const result = await engine.transcribeVideo({ video: youtube, language: 'auto', tmpDir, onProgress: progress });

    expect(result).toEqual({
      durationSec: 740.5,
      segments: [
        { start: 3, end: 600, text: 'first' },
        { start: 605, end: 740.5, text: 'second' },
      ],
    });
    expect(bodies.map((b) => b.contents[0].parts[0].videoMetadata)).toEqual([
      { startOffset: '5400s', endOffset: '5410s', fps: 0.05 },
      { startOffset: '0s', endOffset: '600s', fps: 0.05 },
      { startOffset: '600s', endOffset: '740.5s', fps: 0.05 },
    ]);
    expect(progress).toHaveBeenCalledWith('transcribing', 'Transcribing part 2 of 2 with Gemini.');
  });

  it('stops at the first window past the end when Gemini does not state the length', async () => {
    const bare = refusal('start_offset must be before end_offset and before the end of the media.');
    const { fetchFn } = geminiFetch([bare, text('[00:01] only'), bare]);
    const engine = new GeminiTranscriptionEngine(configured(), { fetch: fetchFn });

    const result = await engine.transcribeVideo({ video: youtube, language: 'auto', tmpDir });

    expect(result.segments.map((s) => s.text)).toEqual(['only']);
    expect(result.durationSec).toBe(600);
  });

  it('fails a YouTube video longer than the limit before transcribing any of it', async () => {
    const { fetchFn, bodies } = geminiFetch([text('[90:01] still talking')]);
    const engine = new GeminiTranscriptionEngine(configured(), { fetch: fetchFn });

    await expect(engine.transcribeVideo({ video: youtube, language: 'auto', tmpDir })).rejects.toThrow(
      'duration_limit: video is longer than 5400s',
    );
    expect(bodies).toHaveLength(1);
  });

  it('downloads Bilibili audio, compresses it into chunks and offsets each chunk', async () => {
    const commands: Array<{ command: string; args: string[] }> = [];
    const runner: CommandRunner = async (command, args) => {
      commands.push({ command, args });
      if (command === 'ffprobe') return { code: 0, stdout: '700.5\n', stderr: '' };
      const pattern = args.at(-1)!;
      fs.writeFileSync(pattern.replace('%03d', '000'), 'ogg-0');
      fs.writeFileSync(pattern.replace('%03d', '001'), 'ogg-1');
      return { code: 0, stdout: '', stderr: '' };
    };
    const bilibili = {
      locate: vi.fn(async () => ({ durationSec: 700, urls: ['https://cdn.example/a.m4s'] })),
      download: vi.fn(async (_track: unknown, dest: string) => fs.writeFileSync(dest, 'm4a')),
    } as unknown as BilibiliAudioSource;
    const { fetchFn, bodies } = geminiFetch([text('[00:01] 开头'), text('[00:30] 后面')]);
    const engine = new GeminiTranscriptionEngine(configured(), { fetch: fetchFn, runner, bilibili });

    const result = await engine.transcribeVideo({ video: bilibiliVideo, language: 'zh', tmpDir });

    expect(result).toEqual({
      durationSec: 700.5,
      segments: [
        { start: 1, end: 600, text: '开头' },
        { start: 630, end: 700.5, text: '后面' },
      ],
    });
    const ffmpeg = commands.find((c) => c.command === 'ffmpeg')!;
    expect(ffmpeg.args).toEqual(expect.arrayContaining(['libopus', '16k', 'segment', '600']));
    expect(bodies[1].contents[0].parts[0].inlineData).toEqual({
      mimeType: 'audio/ogg',
      data: Buffer.from('ogg-1').toString('base64'),
    });
  });

  it('refuses a Bilibili video over the limit before downloading it', async () => {
    const bilibili = {
      locate: vi.fn(async () => ({ durationSec: 6000, urls: ['https://cdn.example/a.m4s'] })),
      download: vi.fn(),
    } as unknown as BilibiliAudioSource;
    const engine = new GeminiTranscriptionEngine(configured(), { bilibili });

    await expect(engine.transcribeVideo({ video: bilibiliVideo, language: 'auto', tmpDir })).rejects.toThrow(
      'duration_limit: 6000s exceeds 5400s',
    );
    expect(bilibili.download).not.toHaveBeenCalled();
  });

  it('reports an over-limit voice note without calling Gemini', async () => {
    const runner: CommandRunner = async () => ({ code: 0, stdout: '240\n', stderr: '' });
    const { fetchFn } = geminiFetch([]);
    const engine = new GeminiTranscriptionEngine(configured(), { fetch: fetchFn, runner });

    await expect(
      engine.transcribeAudioFile({
        audioPath: path.join(tmpDir, 'v.ogg'),
        language: 'auto',
        tmpDir,
        maxDurationSec: 180,
      }),
    ).resolves.toEqual({ status: 'duration_limit', durationSec: 240 });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('transcriptFiles', () => {
  it('writes an empty transcript as empty files rather than a stray newline', () => {
    expect(transcriptFiles({ durationSec: 5, segments: [] }, { model: 'm', language: 'auto' })).toMatchObject({
      text: '',
      srt: '',
    });
  });
});
