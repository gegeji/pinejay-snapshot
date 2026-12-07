import { describe, expect, it, vi } from 'vitest';

import type { GoogleTokenSource, ServiceAccount } from '../../shared/credentials/google-service-account.js';
import {
  buildExpressiveBody,
  buildStandardBody,
  expressiveEndpoint,
  fetchWithTimeout,
  GoogleTtsClient,
  parseExpressiveResponse,
  parseStandardResponse,
  STANDARD_SYNTHESIZE_URL,
} from './google-tts.js';

const account: ServiceAccount = {
  projectId: 'example-project',
  clientEmail: 'tts@example-project.iam.gserviceaccount.com',
  privateKey: 'unused',
  tokenUri: 'https://oauth2.googleapis.com/token',
};
const tokens = { accessToken: vi.fn(async () => 'access-token') } as unknown as GoogleTokenSource;

describe('standard request', () => {
  it('names the voice and language and asks for the encoding', () => {
    expect(
      buildStandardBody({
        text: '你好',
        voice: 'cmn-CN-Chirp3-HD-Achernar',
        languageCode: 'cmn-CN',
        encoding: 'OGG_OPUS',
      }),
    ).toEqual({
      input: { text: '你好' },
      voice: { languageCode: 'cmn-CN', name: 'cmn-CN-Chirp3-HD-Achernar' },
      audioConfig: { audioEncoding: 'OGG_OPUS' },
    });
  });

  it('decodes audioContent and rejects a response without it', () => {
    expect(parseStandardResponse(JSON.stringify({ audioContent: Buffer.from('OggS').toString('base64') }))).toEqual(
      Buffer.from('OggS'),
    );
    expect(() => parseStandardResponse('{}')).toThrow(/no audioContent/);
  });

  it('authenticates with the API key header, never the URL', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ audioContent: 'AA==' }), { status: 200 }));
    const client = new GoogleTtsClient({ fetch: fetchFn, tokens });

    await client.synthesizeStandard('test-key', {
      text: 'hi',
      voice: 'v',
      languageCode: 'en-US',
      encoding: 'LINEAR16',
    });

    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe(STANDARD_SYNTHESIZE_URL);
    expect(init.headers['x-goog-api-key']).toBe('test-key');
  });

  it('reports the HTTP status of a refusal', async () => {
    const client = new GoogleTtsClient({
      fetch: async () => new Response('{"error":{"status":"PERMISSION_DENIED"}}', { status: 403 }),
      tokens,
    });
    await expect(
      client.synthesizeStandard('k', { text: 'hi', voice: 'v', languageCode: 'en-US', encoding: 'OGG_OPUS' }),
    ).rejects.toThrow(/Cloud TTS returned HTTP 403/);
  });
});

describe('expressive request', () => {
  it('puts the style in speechMetadata, never in the text, and sends no maxOutputTokens', () => {
    const body = buildExpressiveBody({
      parts: [{ text: '今天下雪了。', style: '轻声，带着惊喜' }],
      languageCode: 'cmn-CN',
      voice: 'Kore',
    });
    expect(body).toEqual({
      contents: [{ role: 'user', parts: [{ text: '今天下雪了。', speechMetadata: { style: '轻声，带着惊喜' } }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { languageCode: 'cmn-CN', voiceConfig: { voice: 'Kore' } },
      },
    });
    expect(JSON.stringify(body)).not.toContain('maxOutputTokens');
  });

  it('omits speechMetadata when there is no style', () => {
    const body = buildExpressiveBody({ parts: [{ text: 'hi' }], languageCode: 'en-US', voice: 'Kore' });
    expect((body.contents as Array<{ parts: unknown[] }>)[0]!.parts).toEqual([{ text: 'hi' }]);
  });

  it('shapes a two-speaker request with one voice per speaker label', () => {
    const body = buildExpressiveBody({
      parts: [
        { text: '今天去公园散步，好吗？', speaker: 'A', style: 'Warm.' },
        { text: '好呀。', speaker: 'B' },
      ],
      languageCode: 'cmn-CN',
      voice: 'ignored',
      speakers: [
        { speaker: 'A', voice: 'Kore' },
        { speaker: 'B', voice: 'Charon' },
      ],
    });
    expect(body.generationConfig).toEqual({
      responseModalities: ['AUDIO'],
      speechConfig: {
        languageCode: 'cmn-CN',
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            { speaker: 'A', voiceConfig: { voice: 'Kore' } },
            { speaker: 'B', voiceConfig: { voice: 'Charon' } },
          ],
        },
      },
    });
    expect((body.contents as Array<{ parts: unknown[] }>)[0]!.parts).toEqual([
      { text: '今天去公园散步，好吗？', speechMetadata: { speaker: 'A', style: 'Warm.' } },
      { text: '好呀。', speechMetadata: { speaker: 'B' } },
    ]);
  });

  it('finds the inline audio among the parts and reads audio and text tokens', () => {
    const wav = Buffer.from('RIFF....WAVE');
    const result = parseExpressiveResponse(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: 'ignored' }, { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 12,
          candidatesTokenCount: 130,
          candidatesTokensDetails: [
            { modality: 'AUDIO', tokenCount: 125 },
            { modality: 'TEXT', tokenCount: 5 },
          ],
        },
      }),
    );
    expect(result.wav).toEqual(wav);
    expect(result.usage).toEqual({ promptTokens: 12, audioTokens: 125, textTokens: 5 });
  });

  it('counts every output token as audio when no breakdown is given', () => {
    const result = parseExpressiveResponse(
      JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { data: 'AA==' } }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 50 },
      }),
    );
    expect(result.usage).toEqual({ promptTokens: 3, audioTokens: 50, textTokens: 0 });
    expect(() => parseExpressiveResponse(JSON.stringify({ candidates: [] }))).toThrow(/no audio/);
  });

  it('calls the global endpoint with a bearer token and the quota project', async () => {
    expect(expressiveEndpoint('p', 'global', 'gemini-3.8-flash-tts')).toBe(
      'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-3.8-flash-tts:generateContent',
    );
    expect(expressiveEndpoint('p', 'us-central1', 'm')).toMatch(/^https:\/\/us-central1-aiplatform\.googleapis\.com\//);

    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: 'AA==' } }] } }] }), {
          status: 200,
        }),
    );
    const client = new GoogleTtsClient({ fetch: fetchFn, tokens });
    await client.synthesizeExpressive(
      account,
      { model: 'gemini-3.8-flash-tts', location: 'global' },
      { parts: [{ text: 'hi' }], languageCode: 'en-US', voice: 'Kore' },
    );
    const init = (fetchFn.mock.calls[0]! as unknown as [string, { headers: Record<string, string> }])[1];
    expect(init.headers.authorization).toBe('Bearer access-token');
    expect(init.headers['x-goog-user-project']).toBe('example-project');
  });
});

describe('fetchWithTimeout', () => {
  it('fails a request that does not answer in time', async () => {
    const slow = fetchWithTimeout(() => new Promise<Response>(() => {}), 20);
    await expect(
      slow('https://texttospeech.googleapis.com/x', { method: 'POST', headers: {}, body: '' }),
    ).rejects.toThrow(/texttospeech.googleapis.com timed out after 20ms/);
  });
});
