import type { AuthFetch, GoogleTokenSource, ServiceAccount } from '../../shared/credentials/google-service-account.js';
import { log } from '../../shared/log.js';
import type { VideoTranscriptionLanguage } from './types.js';

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export type GeminiFetch = AuthFetch;

export interface GeminiTranscriberOptions {
  fetch: GeminiFetch;
  tokens: GoogleTokenSource;
  account: () => ServiceAccount;
  model: string;
  location: string;
}

export type YouTubeWindowResult =
  { status: 'ok'; segments: TranscriptSegment[] } | { status: 'past_end'; mediaDurationSec: number | null };

export class GeminiTranscriptionError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = 'GeminiTranscriptionError';
  }
}

const YOUTUBE_FPS = 0.05;
const MAX_OUTPUT_TOKENS = 32_768;

const LANGUAGE_HINTS: Record<Exclude<VideoTranscriptionLanguage, 'auto'>, string> = {
  zh: 'The speech is mainly Chinese.',
  ja: 'The speech is mainly Japanese.',
  en: 'The speech is mainly English.',
};

export class GeminiTranscriber {
  constructor(private readonly options: GeminiTranscriberOptions) {}

  get model(): string {
    return this.options.model;
  }

  async transcribeYouTubeWindow(input: {
    url: string;
    startSec: number;
    endSec: number;
    language: VideoTranscriptionLanguage;
  }): Promise<YouTubeWindowResult> {
    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              fileData: { fileUri: input.url, mimeType: 'video/*' },
              videoMetadata: { startOffset: `${input.startSec}s`, endOffset: `${input.endSec}s`, fps: YOUTUBE_FPS },
            },
            { text: transcriptionPrompt('video', input.language) },
          ],
        },
      ],
      generationConfig: { temperature: 0, mediaResolution: 'MEDIA_RESOLUTION_LOW', maxOutputTokens: MAX_OUTPUT_TOKENS },
    };
    let text: string;
    try {
      text = await this.generate(body, `youtube ${input.startSec}-${input.endSec}s`);
    } catch (err) {
      if (err instanceof GeminiTranscriptionError && err.httpStatus === 400 && /end of the media/i.test(err.message)) {
        const match = /end of the media \(([\d.]+)s\)/i.exec(err.message);
        return { status: 'past_end', mediaDurationSec: match ? Number(match[1]) : null };
      }
      throw err;
    }
    const parsed = parseTimedLines(text, 0);
    const relative = parsed.length > 0 && input.startSec > 0 && parsed[0].start < input.startSec - 5;
    const shifted = relative ? parsed.map((s) => ({ ...s, start: s.start + input.startSec })) : parsed;
    return { status: 'ok', segments: closeSegments(shifted, input.startSec, input.endSec) };
  }

  async transcribeAudioChunk(input: {
    data: Buffer;
    mimeType: string;
    offsetSec: number;
    durationSec: number;
    language: VideoTranscriptionLanguage;
  }): Promise<TranscriptSegment[]> {
    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: input.mimeType, data: input.data.toString('base64') } },
            { text: transcriptionPrompt('audio', input.language) },
          ],
        },
      ],
      generationConfig: { temperature: 0, maxOutputTokens: MAX_OUTPUT_TOKENS },
    };
    const text = await this.generate(body, `audio chunk at ${Math.round(input.offsetSec)}s`);
    return closeSegments(parseTimedLines(text, input.offsetSec), input.offsetSec, input.offsetSec + input.durationSec);
  }

  private async generate(body: unknown, label: string): Promise<string> {
    const account = this.options.account();
    const token = await this.options.tokens.accessToken(account);
    const res = await this.options.fetch(endpoint(account.projectId, this.options.location, this.options.model), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-goog-user-project': account.projectId,
      },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    const parsed = parseJson(raw);
    if (!res.ok) {
      const message = parsed?.error?.message ?? raw.slice(0, 300);
      throw new GeminiTranscriptionError(describeHttpFailure(res.status, message), res.status);
    }
    const candidate = parsed?.candidates?.[0];
    const finish = candidate?.finishReason;
    if (!candidate || (finish && finish !== 'STOP')) {
      const reason = finish ?? parsed?.promptFeedback?.blockReason ?? 'no candidate';
      throw new GeminiTranscriptionError(`Gemini returned no complete transcript for ${label} (${reason})`);
    }
    const usage = parsed?.usageMetadata;
    log.info('video-transcription: Gemini request finished', {
      model: this.options.model,
      label,
      promptTokens: usage?.promptTokenCount,
      outputTokens: usage?.candidatesTokenCount,
    });
    return (candidate.content?.parts ?? []).map((part) => part.text ?? '').join('');
  }
}

interface GenerateContentResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { message?: string };
}

function parseJson(raw: string): GenerateContentResponse | null {
  try {
    return JSON.parse(raw) as GenerateContentResponse;
  } catch {
    return null;
  }
}

function endpoint(projectId: string, location: string, model: string): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

function describeHttpFailure(status: number, message: string): string {
  if (status === 403 && /caller does not have permission/i.test(message))
    return `Gemini could not open the video (HTTP 403): it may be private, removed or region-restricted. ${message}`;
  return `Gemini request failed with HTTP ${status}: ${message}`;
}

function transcriptionPrompt(kind: 'video' | 'audio', language: VideoTranscriptionLanguage): string {
  const hint = language === 'auto' ? '' : ` ${LANGUAGE_HINTS[language]}`;
  const origin = kind === 'video' ? 'the start of the full video' : 'the start of this audio';
  return [
    `Transcribe all speech in this ${kind} verbatim in the language it is spoken.${hint}`,
    'Do not translate, summarize, or describe music, sounds or visuals.',
    `Write one utterance per line, starting with its start time as [mm:ss] or [h:mm:ss], measured from ${origin}.`,
    'Write nothing else. If there is no speech, write nothing.',
  ].join(' ');
}

const TIMED_LINE = /^\s*\[(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?:[.,]\d+)?\]\s*(.*)$/;

export function parseTimedLines(text: string, offsetSec: number): Array<{ start: number; text: string }> {
  const out: Array<{ start: number; text: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = TIMED_LINE.exec(trimmed);
    if (match) {
      const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      const body = match[4].trim();
      if (body) out.push({ start: offsetSec + seconds, text: body });
      continue;
    }
    const last = out.at(-1);
    if (last) last.text = `${last.text} ${trimmed}`;
    else out.push({ start: offsetSec, text: trimmed });
  }
  return out;
}

export function closeSegments(
  segments: Array<{ start: number; text: string }>,
  windowStart: number,
  windowEnd: number,
): TranscriptSegment[] {
  const sorted = segments
    .map((s) => ({ ...s, start: Math.min(Math.max(s.start, windowStart), windowEnd) }))
    .sort((a, b) => a.start - b.start);
  return sorted.map((s, i) => ({
    start: s.start,
    end: Math.max(s.start, i + 1 < sorted.length ? sorted[i + 1].start : windowEnd),
    text: s.text,
  }));
}
