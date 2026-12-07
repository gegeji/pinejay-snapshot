import type { AuthFetch, GoogleTokenSource, ServiceAccount } from '../../shared/credentials/google-service-account.js';

export const STANDARD_SYNTHESIZE_URL = 'https://texttospeech.googleapis.com/v1/text:synthesize';
export const STANDARD_MODEL = 'chirp3-hd';

export type TtsFetch = AuthFetch;
export type StandardEncoding = 'OGG_OPUS' | 'LINEAR16';

export interface StandardRequest {
  text: string;
  voice: string;
  languageCode: string;
  encoding: StandardEncoding;
}

export function buildStandardBody(req: StandardRequest): Record<string, unknown> {
  return {
    input: { text: req.text },
    voice: { languageCode: req.languageCode, name: req.voice },
    audioConfig: { audioEncoding: req.encoding },
  };
}

export function parseStandardResponse(text: string): Buffer {
  let parsed: { audioContent?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch (err) {
    throw new Error('Cloud TTS returned non-JSON', { cause: err });
  }
  if (typeof parsed.audioContent !== 'string' || !parsed.audioContent) {
    throw new Error('Cloud TTS returned no audioContent');
  }
  return Buffer.from(parsed.audioContent, 'base64');
}

export interface ExpressivePart {
  text: string;
  speaker?: string;
  style?: string;
}

export interface ExpressiveRequest {
  parts: ExpressivePart[];
  languageCode: string;
  voice?: string;
  speakers?: Array<{ speaker: string; voice: string }>;
}

export function buildExpressiveBody(req: ExpressiveRequest): Record<string, unknown> {
  const parts = req.parts.map((part) => {
    const metadata: Record<string, string> = {};
    if (part.speaker) metadata.speaker = part.speaker;
    if (part.style) metadata.style = part.style;
    return Object.keys(metadata).length > 0 ? { text: part.text, speechMetadata: metadata } : { text: part.text };
  });
  const speechConfig: Record<string, unknown> = { languageCode: req.languageCode };
  if (req.speakers && req.speakers.length > 0) {
    speechConfig.multiSpeakerVoiceConfig = {
      speakerVoiceConfigs: req.speakers.map((s) => ({ speaker: s.speaker, voiceConfig: { voice: s.voice } })),
    };
  } else {
    speechConfig.voiceConfig = { voice: req.voice };
  }
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig },
  };
}

export interface ExpressiveUsage {
  promptTokens: number;
  audioTokens: number;
  textTokens: number;
}

export interface ExpressiveResult {
  wav: Buffer;
  usage: ExpressiveUsage;
}

interface GenerateContentResponse {
  candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown } }> } }>;
  usageMetadata?: {
    promptTokenCount?: unknown;
    candidatesTokenCount?: unknown;
    candidatesTokensDetails?: Array<{ modality?: unknown; tokenCount?: unknown }>;
  };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function parseExpressiveResponse(text: string): ExpressiveResult {
  let parsed: GenerateContentResponse;
  try {
    parsed = JSON.parse(text) as GenerateContentResponse;
  } catch (err) {
    throw new Error('Gemini TTS returned non-JSON', { cause: err });
  }
  const parts = parsed.candidates?.[0]?.content?.parts ?? [];
  const audio = parts.find((part) => typeof part.inlineData?.data === 'string' && part.inlineData.data);
  if (!audio) throw new Error('Gemini TTS returned no audio');
  const usage: ExpressiveUsage = { promptTokens: 0, audioTokens: 0, textTokens: 0 };
  const meta = parsed.usageMetadata;
  if (meta) {
    usage.promptTokens = count(meta.promptTokenCount);
    const details = meta.candidatesTokensDetails ?? [];
    for (const detail of details) {
      if (detail.modality === 'AUDIO') usage.audioTokens += count(detail.tokenCount);
      else if (detail.modality === 'TEXT') usage.textTokens += count(detail.tokenCount);
    }
    if (details.length === 0) usage.audioTokens = count(meta.candidatesTokenCount);
  }
  return { wav: Buffer.from(audio.inlineData!.data as string, 'base64'), usage };
}

export function expressiveEndpoint(projectId: string, location: string, model: string): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

export interface GoogleTtsClientOptions {
  fetch: TtsFetch;
  tokens: GoogleTokenSource;
}

export class GoogleTtsClient {
  constructor(private readonly options: GoogleTtsClientOptions) {}

  async synthesizeStandard(apiKey: string, req: StandardRequest): Promise<Buffer> {
    const text = await this.post(
      'Cloud TTS',
      STANDARD_SYNTHESIZE_URL,
      { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      buildStandardBody(req),
    );
    return parseStandardResponse(text);
  }

  async synthesizeExpressive(
    account: ServiceAccount,
    target: { model: string; location: string },
    req: ExpressiveRequest,
  ): Promise<ExpressiveResult> {
    const token = await this.options.tokens.accessToken(account);
    const text = await this.post(
      'Gemini TTS',
      expressiveEndpoint(account.projectId, target.location, target.model),
      {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-goog-user-project': account.projectId,
      },
      buildExpressiveBody(req),
    );
    return parseExpressiveResponse(text);
  }

  private async post(label: string, url: string, headers: Record<string, string>, body: unknown): Promise<string> {
    const res = await this.options.fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${label} returned HTTP ${res.status}: ${text.slice(0, 300)}`);
    return text;
  }
}

export function fetchWithTimeout(fetchFn: TtsFetch, timeoutMs: number): TtsFetch {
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
        fetchFn(url, init).then(async (res) => {
          const body = await res.arrayBuffer();
          return new Response(body, { status: res.status, headers: res.headers });
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
