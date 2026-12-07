import { VOICE_REALTIME_TOOLS } from './read-tools.js';

export const VOICE_MODES = ['gpt-live', 'gpt-realtime', 'gemini-live'] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

export interface VoiceRuntimeConfig {
  enabled: boolean;
  openaiApiKey: string | null;
  geminiApiKey: string | null;
  defaultMode: VoiceMode;
  gptLiveModel: string;
  gptLiveBackendModel: string;
  gptLiveVoice: string;
  gptLiveEndpointUrl: string;
  gptRealtimeModel: string;
  gptRealtimeVoice: string;
  gptRealtimeTranscribeModel: string;
  gptRealtimeSecretUrl: string;
  gptRealtimeCallsUrl: string;
  geminiLiveModel: string;
  geminiLiveVoice: string;
  geminiTokenUrl: string;
  geminiWsBaseUrl: string;
  maxDurationSec: number;
}

export interface VoiceModeAvailability {
  id: VoiceMode;
  available: boolean;
  model: string;
}

export type VoiceTransportBootstrap =
  | {
      mode: 'gpt-live';
      sdpAnswer: string;
      liveSessionId: string | null;
      model: string;
      backendModel: string;
      voice: string;
    }
  | {
      mode: 'gpt-realtime';
      clientSecret: string;
      expiresAt: string;
      model: string;
      voice: string;
      webrtcUrl: string;
      tools: typeof VOICE_REALTIME_TOOLS;
      instructions: string;
    }
  | {
      mode: 'gemini-live';
      accessToken: string;
      expiresAt: string;
      model: string;
      voice: string;
      wsUrl: string;
      setup: Record<string, unknown>;
    };

const DEFAULT_GPT_LIVE_MODEL = 'gpt-live-1.1';
const DEFAULT_GPT_LIVE_BACKEND_MODEL = 'gpt-6-luna';
const DEFAULT_GPT_LIVE_VOICE = 'marin';
const DEFAULT_GPT_LIVE_ENDPOINT = 'https://api.openai.com/v1/live/sessions';

const DEFAULT_GPT_REALTIME_MODEL = 'gpt-realtime-2.1';
const DEFAULT_GPT_REALTIME_VOICE = 'alloy';
const DEFAULT_GPT_REALTIME_TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
const DEFAULT_GPT_REALTIME_SECRET_URL = 'https://api.openai.com/v1/realtime/client_secrets';
const DEFAULT_GPT_REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls';

const DEFAULT_GEMINI_LIVE_MODEL = 'models/gemini-2.5-flash-native-audio-preview-12-2025';
const DEFAULT_GEMINI_LIVE_VOICE = 'Puck';
const DEFAULT_GEMINI_TOKEN_URL = 'https://generativelanguage.googleapis.com/v1alpha/auth_tokens';
const DEFAULT_GEMINI_WS_BASE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained';

async function readUpstreamErrorDetail(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return '';
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
      const msg =
        typeof parsed.error === 'string'
          ? parsed.error
          : typeof parsed.error?.message === 'string'
            ? parsed.error.message
            : typeof parsed.message === 'string'
              ? parsed.message
              : '';
      if (msg) return `: ${msg.slice(0, 240)}`;
    } catch {}
    return `: ${text.replace(/\s+/g, ' ').slice(0, 180)}`;
  } catch {
    return '';
  }
}

const DEFAULT_MAX_DURATION_SEC = 1800;

export function isVoiceMode(value: unknown): value is VoiceMode {
  return value === 'gpt-live' || value === 'gpt-realtime' || value === 'gemini-live';
}

export function readVoiceRuntimeConfig(getSetting: (key: string) => string | undefined): VoiceRuntimeConfig {
  const flag = (getSetting('CHRONICLE_VOICE_ENABLED') ?? '').trim().toLowerCase();
  const explicitlyDisabled = flag === '0' || flag === 'false' || flag === 'off';

  const openaiApiKey =
    (getSetting('CHRONICLE_VOICE_OPENAI_API_KEY') ?? '').trim() ||
    (getSetting('CHRONICLE_VOICE_API_KEY') ?? '').trim() ||
    (getSetting('OPENAI_API_KEY') ?? '').trim() ||
    null;
  const geminiApiKey =
    (getSetting('CHRONICLE_VOICE_GEMINI_API_KEY') ?? '').trim() ||
    (getSetting('GEMINI_API_KEY') ?? '').trim() ||
    (getSetting('GOOGLE_API_KEY') ?? '').trim() ||
    null;

  const rawDefault = (getSetting('CHRONICLE_VOICE_DEFAULT_MODE') ?? '').trim();
  const defaultMode: VoiceMode = isVoiceMode(rawDefault)
    ? rawDefault
    : openaiApiKey
      ? 'gpt-live'
      : geminiApiKey
        ? 'gemini-live'
        : 'gpt-live';

  const parsedDuration = Number(getSetting('CHRONICLE_VOICE_MAX_DURATION_SEC'));
  const maxDurationSec =
    Number.isFinite(parsedDuration) && parsedDuration >= 60 && parsedDuration <= 7200
      ? Math.round(parsedDuration)
      : DEFAULT_MAX_DURATION_SEC;

  return {
    enabled: !explicitlyDisabled,
    openaiApiKey,
    geminiApiKey,
    defaultMode,
    gptLiveModel: (getSetting('CHRONICLE_VOICE_GPT_LIVE_MODEL') ?? '').trim() || DEFAULT_GPT_LIVE_MODEL,
    gptLiveBackendModel:
      (getSetting('CHRONICLE_VOICE_GPT_LIVE_BACKEND_MODEL') ?? '').trim() || DEFAULT_GPT_LIVE_BACKEND_MODEL,
    gptLiveVoice: (getSetting('CHRONICLE_VOICE_GPT_LIVE_VOICE') ?? '').trim() || DEFAULT_GPT_LIVE_VOICE,
    gptLiveEndpointUrl: (getSetting('CHRONICLE_VOICE_GPT_LIVE_URL') ?? '').trim() || DEFAULT_GPT_LIVE_ENDPOINT,
    gptRealtimeModel:
      (getSetting('CHRONICLE_VOICE_GPT_REALTIME_MODEL') ?? '').trim() ||
      (getSetting('CHRONICLE_VOICE_MODEL') ?? '').trim() ||
      DEFAULT_GPT_REALTIME_MODEL,
    gptRealtimeVoice:
      (getSetting('CHRONICLE_VOICE_GPT_REALTIME_VOICE') ?? '').trim() ||
      (getSetting('CHRONICLE_VOICE_SPEAKER') ?? '').trim() ||
      DEFAULT_GPT_REALTIME_VOICE,
    gptRealtimeTranscribeModel:
      (getSetting('CHRONICLE_VOICE_GPT_REALTIME_TRANSCRIBE_MODEL') ?? '').trim() ||
      DEFAULT_GPT_REALTIME_TRANSCRIBE_MODEL,
    gptRealtimeSecretUrl: (getSetting('CHRONICLE_VOICE_REALTIME_URL') ?? '').trim() || DEFAULT_GPT_REALTIME_SECRET_URL,
    gptRealtimeCallsUrl:
      (getSetting('CHRONICLE_VOICE_REALTIME_CALLS_URL') ?? '').trim() || DEFAULT_GPT_REALTIME_CALLS_URL,
    geminiLiveModel: (getSetting('CHRONICLE_VOICE_GEMINI_MODEL') ?? '').trim() || DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveVoice: (getSetting('CHRONICLE_VOICE_GEMINI_VOICE') ?? '').trim() || DEFAULT_GEMINI_LIVE_VOICE,
    geminiTokenUrl: (getSetting('CHRONICLE_VOICE_GEMINI_TOKEN_URL') ?? '').trim() || DEFAULT_GEMINI_TOKEN_URL,
    geminiWsBaseUrl: (getSetting('CHRONICLE_VOICE_GEMINI_WS_URL') ?? '').trim() || DEFAULT_GEMINI_WS_BASE_URL,
    maxDurationSec,
  };
}

export function listVoiceModeAvailability(config: VoiceRuntimeConfig): VoiceModeAvailability[] {
  return [
    { id: 'gpt-live', available: Boolean(config.openaiApiKey), model: config.gptLiveModel },
    { id: 'gpt-realtime', available: Boolean(config.openaiApiKey), model: config.gptRealtimeModel },
    { id: 'gemini-live', available: Boolean(config.geminiApiKey), model: config.geminiLiveModel },
  ];
}

function toGeminiFunctionDeclarations() {
  return VOICE_REALTIME_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: {
      type: 'OBJECT',
      properties: Object.fromEntries(
        Object.entries(tool.parameters.properties).map(([key, prop]) => [
          key,
          {
            type: String(prop.type).toUpperCase(),
            description: prop.description,
            ...('enum' in prop && prop.enum ? { enum: prop.enum } : {}),
          },
        ]),
      ),
      ...('required' in tool.parameters && tool.parameters.required ? { required: tool.parameters.required } : {}),
    },
  }));
}

function normalizeSdpOffer(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return `${trimmed.replace(/\r?\n/g, '\r\n')}\r\n`;
}

const TOOL_NAMES = VOICE_REALTIME_TOOLS.map((tool) => tool.name).join('、');

const SEARCH_SPLIT =
  '用户自己的人和事（家人朋友、他的经历、某天的记录）查史库；公开信息（影视作品、书、新闻、地点、名人、商品等）上网查，也用来核对听写出来的片名和专有名词。上网查到的是参考资料，不是用户的经历。';

export type VoiceInstructionRole = 'live-front' | 'live-backend' | 'realtime' | 'gemini';

export function voiceInstructionsFor(role: VoiceInstructionRole, background: string): string {
  switch (role) {
    case 'live-front':
      return `${background}\n查史库和上网查都由后台完成：需要确认人名、档案、往事、某天的记录，或者用户问到公开信息时，把查询交给后台，等结果回来再接着聊；不要凭印象回答。\n${SEARCH_SPLIT}`;
    case 'live-backend':
      return `${background}\n你是后台查询助手：用只读工具（${TOOL_NAMES}）查史库，用网页搜索查公开信息，把查到的要点简短交回给前台，查不到就说没查到。\n${SEARCH_SPLIT}`;
    case 'gemini':
      return `${background}\n需要确认人名、档案、往事或某天的记录时，直接调用只读工具（${TOOL_NAMES}）；用户问到公开信息时用 Google 搜索。\n${SEARCH_SPLIT}`;
    case 'realtime':
      return `${background}\n需要确认人名、档案、往事或某天的记录时，直接调用只读工具（${TOOL_NAMES}）。这个模式不能上网，用户问到史库以外的公开信息时如实说明查不了，可以建议换成默认的通话模式。`;
  }
}

export const LIVE_BACKEND_TOOLS = [...VOICE_REALTIME_TOOLS, { type: 'web_search' as const }];

export async function bootstrapVoiceTransport(
  input: {
    mode: VoiceMode;
    instructions: string;
    sdpOffer?: string;
    config: VoiceRuntimeConfig;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<VoiceTransportBootstrap> {
  if (!input.config.enabled) {
    throw new Error('chronicle voice is disabled');
  }

  if (input.mode === 'gpt-live') {
    if (!input.config.openaiApiKey) {
      throw new Error('openai api key is not configured for gpt-live');
    }
    const sdp = normalizeSdpOffer(input.sdpOffer ?? '');
    if (!sdp) {
      throw new Error('sdp offer is required for gpt-live');
    }
    const response = await fetchImpl(input.config.gptLiveEndpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.config.openaiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        session: {
          model: input.config.gptLiveModel,
          instructions: voiceInstructionsFor('live-front', input.instructions),
          audio: { output: { voice: input.config.gptLiveVoice } },
          delegation: {
            type: 'responses',
            responses: {
              model: input.config.gptLiveBackendModel,
              instructions: voiceInstructionsFor('live-backend', input.instructions),
              tools: LIVE_BACKEND_TOOLS,
              tool_choice: 'auto',
            },
          },
        },
        transport: {
          type: 'webrtc',
          sdp,
        },
      }),
    });
    if (!response.ok) {
      const detail = await readUpstreamErrorDetail(response);
      throw new Error(`gpt-live session request failed (${response.status})${detail}`);
    }
    const data = (await response.json()) as {
      id?: string;
      session_id?: string;
      session?: { id?: string };
      sdp?: string;
      transport?: { sdp?: string };
    };
    const sdpAnswer = data.transport?.sdp ?? data.sdp;
    if (typeof sdpAnswer !== 'string' || !sdpAnswer.trim()) {
      throw new Error('gpt-live response missing sdp answer');
    }
    return {
      mode: 'gpt-live',
      sdpAnswer,
      liveSessionId: data.session?.id ?? data.id ?? data.session_id ?? null,
      model: input.config.gptLiveModel,
      backendModel: input.config.gptLiveBackendModel,
      voice: input.config.gptLiveVoice,
    };
  }

  if (input.mode === 'gpt-realtime') {
    if (!input.config.openaiApiKey) {
      throw new Error('openai api key is not configured for gpt-realtime');
    }
    const response = await fetchImpl(input.config.gptRealtimeSecretUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.config.openaiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expires_after: { anchor: 'created_at', seconds: 600 },
        session: {
          type: 'realtime',
          model: input.config.gptRealtimeModel,
          instructions: voiceInstructionsFor('realtime', input.instructions),
          audio: {
            input: { transcription: { model: input.config.gptRealtimeTranscribeModel } },
            output: { voice: input.config.gptRealtimeVoice },
          },
          tools: VOICE_REALTIME_TOOLS,
          tool_choice: 'auto',
        },
      }),
    });
    if (!response.ok) {
      const detail = await readUpstreamErrorDetail(response);
      throw new Error(`gpt-realtime client_secrets request failed (${response.status})${detail}`);
    }
    const data = (await response.json()) as {
      value?: string;
      expires_at?: number;
      client_secret?: { value?: string; expires_at?: number };
      session?: { model?: string };
    };
    const secretValue = data.value ?? data.client_secret?.value;
    if (typeof secretValue !== 'string' || !secretValue.trim()) {
      throw new Error('gpt-realtime response missing ephemeral client secret');
    }
    const rawExpires = data.expires_at ?? data.client_secret?.expires_at;
    const expiresAt =
      typeof rawExpires === 'number'
        ? new Date(rawExpires * 1000).toISOString()
        : new Date(Date.now() + 600_000).toISOString();
    const model = data.session?.model || input.config.gptRealtimeModel;
    return {
      mode: 'gpt-realtime',
      clientSecret: secretValue,
      expiresAt,
      model,
      voice: input.config.gptRealtimeVoice,
      webrtcUrl: input.config.gptRealtimeCallsUrl,
      tools: VOICE_REALTIME_TOOLS,
      instructions: voiceInstructionsFor('realtime', input.instructions),
    };
  }

  if (!input.config.geminiApiKey) {
    throw new Error('gemini api key is not configured for gemini-live');
  }
  const nowMs = Date.now();
  const expireTime = new Date(nowMs + 30 * 60_000).toISOString();
  const newSessionExpireTime = new Date(nowMs + 2 * 60_000).toISOString();
  const response = await fetchImpl(input.config.geminiTokenUrl, {
    method: 'POST',
    headers: {
      'x-goog-api-key': input.config.geminiApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      uses: 1,
      expireTime,
      newSessionExpireTime,
    }),
  });
  if (!response.ok) {
    const detail = await readUpstreamErrorDetail(response);
    throw new Error(`gemini-live auth_tokens request failed (${response.status})${detail}`);
  }
  const data = (await response.json()) as { name?: string; token?: string; expireTime?: string };
  const accessToken = data.name ?? data.token;
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    throw new Error('gemini-live response missing ephemeral token');
  }
  return {
    mode: 'gemini-live',
    accessToken,
    expiresAt: data.expireTime ?? expireTime,
    model: input.config.geminiLiveModel,
    voice: input.config.geminiLiveVoice,
    wsUrl: `${input.config.geminiWsBaseUrl}?access_token=${encodeURIComponent(accessToken)}`,
    setup: {
      model: input.config.geminiLiveModel,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: input.config.geminiLiveVoice },
          },
        },
      },
      systemInstruction: {
        parts: [{ text: voiceInstructionsFor('gemini', input.instructions) }],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [{ functionDeclarations: toGeminiFunctionDeclarations() }, { googleSearch: {} }],
    },
  };
}
