import { describe, expect, it, vi } from 'vitest';

import type { GoogleTokenSource, ServiceAccount } from '../../shared/credentials/google-service-account.js';
import { closeSegments, GeminiTranscriber, parseTimedLines, type GeminiFetch } from './gemini-client.js';

const account: ServiceAccount = {
  projectId: 'demo-project',
  clientEmail: 'demo@example.invalid',
  privateKey: 'unused',
  tokenUri: 'https://oauth2.example.invalid/token',
};
const tokens = { accessToken: async () => 'token-1' } as unknown as GoogleTokenSource;

function reply(text: string, finishReason = 'STOP'): Response {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason }] }), {
    status: 200,
  });
}

function failure(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

function transcriber(fetchFn: GeminiFetch): GeminiTranscriber {
  return new GeminiTranscriber({
    fetch: fetchFn,
    tokens,
    account: () => account,
    model: 'gemini-test',
    location: 'global',
  });
}

const youtubeWindow = { url: 'https://www.youtube.com/watch?v=TTCDLykCk5I', language: 'auto' as const };

describe('parseTimedLines', () => {
  it('reads [mm:ss] and [h:mm:ss] stamps and joins unstamped lines to the previous utterance', () => {
    expect(parseTimedLines('[00:05] 你好\n继续说\n\n[1:02:03] later\n[01:00.5] fractional', 10)).toEqual([
      { start: 15, text: '你好 继续说' },
      { start: 3733, text: 'later' },
      { start: 70, text: 'fractional' },
    ]);
  });

  it('starts text before any stamp at the offset', () => {
    expect(parseTimedLines('no stamp here', 600)).toEqual([{ start: 600, text: 'no stamp here' }]);
  });
});

describe('closeSegments', () => {
  it('sorts, clamps into the window and ends each segment at the next start', () => {
    expect(
      closeSegments(
        [
          { start: 650, text: 'b' },
          { start: 590, text: 'a' },
          { start: 1300, text: 'c' },
        ],
        600,
        1200,
      ),
    ).toEqual([
      { start: 600, end: 650, text: 'a' },
      { start: 650, end: 1200, text: 'b' },
      { start: 1200, end: 1200, text: 'c' },
    ]);
  });
});

describe('GeminiTranscriber', () => {
  it('clips a YouTube URL to the window and sends it with the service account token', async () => {
    const fetchFn = vi.fn<GeminiFetch>(async () => reply('[10:01] hello\n[10:30] world'));

    const result = await transcriber(fetchFn).transcribeYouTubeWindow({
      ...youtubeWindow,
      startSec: 600,
      endSec: 1200,
      language: 'en',
    });

    expect(result).toEqual({
      status: 'ok',
      segments: [
        { start: 601, end: 630, text: 'hello' },
        { start: 630, end: 1200, text: 'world' },
      ],
    });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models/gemini-test:generateContent',
    );
    expect(init.headers).toMatchObject({ authorization: 'Bearer token-1', 'x-goog-user-project': 'demo-project' });
    const body = JSON.parse(init.body);
    expect(body.contents[0].parts[0]).toEqual({
      fileData: { fileUri: 'https://www.youtube.com/watch?v=TTCDLykCk5I', mimeType: 'video/*' },
      videoMetadata: { startOffset: '600s', endOffset: '1200s', fps: 0.05 },
    });
    expect(body.contents[0].parts[1].text).toContain('mainly English');
  });

  it('shifts stamps the model counted from the clip instead of the video', async () => {
    const result = await transcriber(async () => reply('[00:01] hello')).transcribeYouTubeWindow({
      ...youtubeWindow,
      startSec: 600,
      endSec: 1200,
    });
    expect(result).toMatchObject({ status: 'ok', segments: [{ start: 601 }] });
  });

  it('reports a window past the end with the length Gemini states', async () => {
    const atEnd = transcriber(async () =>
      failure(400, 'start_offset (5400s) is at or after the end of the media (740.531s).'),
    );
    const bare = transcriber(async () =>
      failure(400, 'start_offset must be before end_offset and before the end of the media.'),
    );
    const input = { ...youtubeWindow, startSec: 5400, endSec: 5410 };

    expect(await atEnd.transcribeYouTubeWindow(input)).toEqual({ status: 'past_end', mediaDurationSec: 740.531 });
    expect(await bare.transcribeYouTubeWindow(input)).toEqual({ status: 'past_end', mediaDurationSec: null });
  });

  it('explains a permission refusal as an unreachable video', async () => {
    await expect(
      transcriber(async () => failure(403, 'The caller does not have permission')).transcribeYouTubeWindow({
        ...youtubeWindow,
        startSec: 0,
        endSec: 600,
      }),
    ).rejects.toThrow(/private, removed or region-restricted/);
  });

  it('refuses an answer cut short instead of caching a partial transcript', async () => {
    await expect(
      transcriber(async () => reply('[00:01] partial', 'MAX_TOKENS')).transcribeAudioChunk({
        data: Buffer.from('ogg'),
        mimeType: 'audio/ogg',
        offsetSec: 0,
        durationSec: 600,
        language: 'auto',
      }),
    ).rejects.toThrow(/no complete transcript.*MAX_TOKENS/);
  });

  it('sends an audio chunk inline and places its stamps after the offset', async () => {
    const fetchFn = vi.fn<GeminiFetch>(async () => reply('[00:02] 第一句\n[00:09] 第二句'));

    const segments = await transcriber(fetchFn).transcribeAudioChunk({
      data: Buffer.from('ogg-bytes'),
      mimeType: 'audio/ogg',
      offsetSec: 600,
      durationSec: 30,
      language: 'zh',
    });

    expect(segments).toEqual([
      { start: 602, end: 609, text: '第一句' },
      { start: 609, end: 630, text: '第二句' },
    ]);
    const part = JSON.parse(fetchFn.mock.calls[0][1].body).contents[0].parts[0];
    expect(part).toEqual({ inlineData: { mimeType: 'audio/ogg', data: Buffer.from('ogg-bytes').toString('base64') } });
  });
});
