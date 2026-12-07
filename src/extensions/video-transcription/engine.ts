import fs from 'node:fs';
import path from 'node:path';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { aiEgressFetch } from '../../shared/credentials/ai-egress.js';
import { GoogleTokenSource, readServiceAccount } from '../../shared/credentials/google-service-account.js';
import { BilibiliAudioSource } from './bilibili-audio.js';
import { GeminiTranscriber, type GeminiFetch, type TranscriptSegment } from './gemini-client.js';
import { runCommand, summarize, type CommandRunner } from './util/run-command.js';
import { VIDEO_TRANSCRIPTION_MAX_DURATION_SEC, type VideoJobPhase, type VideoTranscriptionLanguage } from './types.js';
import type { CanonicalVideoUrl } from './video-url.js';

export const DEFAULT_TRANSCRIPTION_MODEL = 'gemini-3.1-flash-lite';
const DEFAULT_LOCATION = 'global';
const SERVICE_ACCOUNT_KEY = 'GOOGLE_TTS_SERVICE_ACCOUNT_FILE';
export const TRANSCRIPTION_CHUNK_SEC = 600;
const REQUEST_TIMEOUT_MS = 300_000;

export interface TranscriptResult {
  durationSec: number;
  segments: TranscriptSegment[];
}

export type ProgressReporter = (phase: VideoJobPhase, message: string) => void;

export interface TranscriptionEngine {
  readonly name: 'gemini';
  model(): string;
  unavailableReason(): string | null;
  transcribeVideo(input: {
    video: CanonicalVideoUrl;
    language: VideoTranscriptionLanguage;
    tmpDir: string;
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<TranscriptResult>;
  transcribeAudioFile(input: {
    audioPath: string;
    language: VideoTranscriptionLanguage;
    tmpDir: string;
    maxDurationSec: number;
    signal?: AbortSignal;
  }): Promise<TranscriptResult | { status: 'duration_limit'; durationSec: number }>;
}

export interface GeminiEngineDeps {
  runner?: CommandRunner;
  fetch?: GeminiFetch;
  bilibili?: BilibiliAudioSource;
}

const tokenSources = new Map<string, GoogleTokenSource>();

export class GeminiTranscriptionEngine implements TranscriptionEngine {
  readonly name = 'gemini' as const;
  private readonly runner: CommandRunner;

  constructor(
    private readonly settings: HostExtensionSettings,
    private readonly deps: GeminiEngineDeps = {},
  ) {
    this.runner = deps.runner ?? runCommand;
  }

  model(): string {
    return this.read('NANOCLAW_TRANSCRIPTION_MODEL') ?? DEFAULT_TRANSCRIPTION_MODEL;
  }

  unavailableReason(): string | null {
    const file = this.read(SERVICE_ACCOUNT_KEY);
    if (!file) return `Transcription needs a Google service account; ${SERVICE_ACCOUNT_KEY} is not set on the Host`;
    if (!fs.existsSync(path.resolve(file)))
      return `Transcription needs a Google service account; the file named by ${SERVICE_ACCOUNT_KEY} does not exist`;
    return null;
  }

  async transcribeVideo(input: {
    video: CanonicalVideoUrl;
    language: VideoTranscriptionLanguage;
    tmpDir: string;
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<TranscriptResult> {
    const report = input.onProgress ?? (() => undefined);
    return input.video.platform === 'youtube'
      ? this.transcribeYouTube(input.video.canonicalUrl, input.language, report, input.signal)
      : this.transcribeBilibili(input.video, input.language, input.tmpDir, report, input.signal);
  }

  async transcribeAudioFile(input: {
    audioPath: string;
    language: VideoTranscriptionLanguage;
    tmpDir: string;
    maxDurationSec: number;
    signal?: AbortSignal;
  }): Promise<TranscriptResult | { status: 'duration_limit'; durationSec: number }> {
    const durationSec = await this.probeDuration(input.audioPath, input.signal);
    if (durationSec > input.maxDurationSec) return { status: 'duration_limit', durationSec };
    const segments = await this.transcribeChunks(
      input.audioPath,
      durationSec,
      input.language,
      input.tmpDir,
      input.signal,
    );
    return { durationSec, segments };
  }

  private async transcribeYouTube(
    url: string,
    language: VideoTranscriptionLanguage,
    report: ProgressReporter,
    signal?: AbortSignal,
  ): Promise<TranscriptResult> {
    const gemini = this.transcriber();
    const limit = VIDEO_TRANSCRIPTION_MAX_DURATION_SEC;
    report('probing', 'Checking the video length with Gemini.');
    const probe = await gemini.transcribeYouTubeWindow({ url, startSec: limit, endSec: limit + 10, language });
    throwIfAborted(signal);
    if (probe.status === 'ok') throw new Error(`duration_limit: video is longer than ${limit}s`);
    const known = probe.mediaDurationSec;

    const segments: TranscriptSegment[] = [];
    const total = known === null ? null : Math.max(1, Math.ceil(known / TRANSCRIPTION_CHUNK_SEC));
    let durationSec = known ?? 0;
    for (let index = 0; index * TRANSCRIPTION_CHUNK_SEC < (known ?? limit); index++) {
      const startSec = index * TRANSCRIPTION_CHUNK_SEC;
      const endSec = Math.min(startSec + TRANSCRIPTION_CHUNK_SEC, known ?? limit);
      report('transcribing', `Transcribing part ${index + 1}${total ? ` of ${total}` : ''} with Gemini.`);
      const window = await gemini.transcribeYouTubeWindow({ url, startSec, endSec, language });
      throwIfAborted(signal);
      if (window.status === 'past_end') {
        if (index === 0) throw new Error('transcription_failed: Gemini reports the video has no playable media');
        durationSec = window.mediaDurationSec ?? Math.min(startSec, segments.at(-1)?.end ?? startSec);
        break;
      }
      segments.push(...window.segments);
      if (known === null) durationSec = endSec;
    }
    return { durationSec, segments };
  }

  private async transcribeBilibili(
    video: CanonicalVideoUrl,
    language: VideoTranscriptionLanguage,
    tmpDir: string,
    report: ProgressReporter,
    signal?: AbortSignal,
  ): Promise<TranscriptResult> {
    const source =
      this.deps.bilibili ?? new BilibiliAudioSource({ cookiesFile: this.read('NANOCLAW_VIDEO_COOKIES_FILE') });
    report('probing', 'Looking up the Bilibili audio track.');
    const track = await source.locate(video, signal);
    if (track.durationSec > VIDEO_TRANSCRIPTION_MAX_DURATION_SEC)
      throw new Error(
        `duration_limit: ${Math.round(track.durationSec)}s exceeds ${VIDEO_TRANSCRIPTION_MAX_DURATION_SEC}s`,
      );
    report('downloading_audio', 'Downloading the audio track from Bilibili.');
    const audioPath = path.join(tmpDir, 'source.m4a');
    await source.download(track, audioPath, signal);
    throwIfAborted(signal);
    const durationSec = await this.probeDuration(audioPath, signal);
    const segments = await this.transcribeChunks(audioPath, durationSec, language, tmpDir, signal, report);
    return { durationSec, segments };
  }

  private async transcribeChunks(
    audioPath: string,
    durationSec: number,
    language: VideoTranscriptionLanguage,
    tmpDir: string,
    signal?: AbortSignal,
    report: ProgressReporter = () => undefined,
  ): Promise<TranscriptSegment[]> {
    report('converting_audio', 'Compressing the audio for Gemini.');
    const chunkDir = path.join(tmpDir, 'chunks');
    fs.mkdirSync(chunkDir, { recursive: true });
    await this.run(
      'conversion_failed',
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-i',
        audioPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libopus',
        '-b:a',
        '16k',
        '-f',
        'segment',
        '-segment_time',
        String(TRANSCRIPTION_CHUNK_SEC),
        '-reset_timestamps',
        '1',
        path.join(chunkDir, 'chunk-%03d.ogg'),
      ],
      signal,
    );
    const chunks = fs
      .readdirSync(chunkDir)
      .filter((name) => /^chunk-\d{3}\.ogg$/.test(name))
      .sort();
    if (chunks.length === 0) throw new Error('conversion_failed: ffmpeg wrote no audio');
    const gemini = this.transcriber();
    const segments: TranscriptSegment[] = [];
    for (const [index, name] of chunks.entries()) {
      throwIfAborted(signal);
      const offsetSec = index * TRANSCRIPTION_CHUNK_SEC;
      report('transcribing', `Transcribing part ${index + 1} of ${chunks.length} with Gemini.`);
      segments.push(
        ...(await gemini.transcribeAudioChunk({
          data: fs.readFileSync(path.join(chunkDir, name)),
          mimeType: 'audio/ogg',
          offsetSec,
          durationSec: Math.max(0, Math.min(TRANSCRIPTION_CHUNK_SEC, durationSec - offsetSec)),
          language,
        })),
      );
    }
    return segments;
  }

  private async probeDuration(audioPath: string, signal?: AbortSignal): Promise<number> {
    const result = await this.run(
      'probe_failed',
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', audioPath],
      signal,
    );
    const duration = Number(result.stdout.trim());
    if (!Number.isFinite(duration) || duration < 0)
      throw new Error(`probe_failed: invalid duration ${result.stdout.trim()}`);
    return duration;
  }

  private async run(phase: string, command: string, args: string[], signal?: AbortSignal) {
    let result;
    try {
      result = await this.runner(command, args, { signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(`${phase}: cannot run ${command} (${err instanceof Error ? err.message : String(err)})`, {
        cause: err,
      });
    }
    if (result.code !== 0) throw new Error(`${phase}: ${summarize(result.stderr || result.stdout, 'command failed')}`);
    return result;
  }

  private transcriber(): GeminiTranscriber {
    const reason = this.unavailableReason();
    if (reason) throw new Error(`not_configured: ${reason}`);
    const file = path.resolve(this.read(SERVICE_ACCOUNT_KEY)!);
    const proxy = this.read('NANOCLAW_AI_EGRESS_PROXY');
    const fetchFn = this.deps.fetch ?? boundedFetch((url, init) => aiEgressFetch(url, init, proxy), REQUEST_TIMEOUT_MS);
    let tokens = this.deps.fetch ? undefined : tokenSources.get(proxy ?? '');
    if (!tokens) {
      tokens = new GoogleTokenSource(fetchFn);
      if (!this.deps.fetch) tokenSources.set(proxy ?? '', tokens);
    }
    return new GeminiTranscriber({
      fetch: fetchFn,
      tokens,
      account: () => readServiceAccount(file),
      model: this.model(),
      location: this.read('NANOCLAW_TRANSCRIPTION_LOCATION') ?? DEFAULT_LOCATION,
    });
  }

  private read(key: string): string | undefined {
    const value = this.settings.get(key)?.trim();
    return value ? value : undefined;
  }
}

function boundedFetch(fetchFn: GeminiFetch, timeoutMs: number): GeminiFetch {
  return async (url, init) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`request to ${new URL(url).host} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([
        fetchFn(url, init).then(
          async (res) => new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers }),
        ),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error('transcription aborted');
}

export function transcriptFiles(
  result: TranscriptResult,
  meta: { model: string; language: VideoTranscriptionLanguage },
): { text: string; srt: string; json: string } {
  const segments = result.segments.map((s) => ({ ...s, text: s.text.trim() })).filter((s) => s.text);
  const text = segments.map((s) => s.text).join('\n');
  const srt = segments.map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join('\n');
  const json = JSON.stringify(
    {
      engine: 'gemini',
      model: meta.model,
      language: meta.language,
      duration_sec: result.durationSec,
      segments: segments.map((s) => ({ start: round(s.start), end: round(s.end), text: s.text })),
    },
    null,
    2,
  );
  return { text: text ? `${text}\n` : '', srt, json };
}

function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rest = ms % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(rest, 3)}`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
