import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import {
  handleGetVideoTranscriptionJob,
  handleReadVideoTranscript,
  handleTranscribeVideo,
} from './video-transcription.js';
import { resultText } from './test-helpers.js';

const originalFetch = globalThis.fetch;

function installFetch(
  handler: (url: string, init?: RequestInit) => unknown,
  init: ResponseInit = { status: 200 },
): void {
  globalThis.fetch = mock(async (url: string | URL, requestInit?: RequestInit) => {
    const body = handler(String(url), requestInit);
    return new Response(JSON.stringify(body), init);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  process.env.NANOCLAW_VIDEO_TRANSCRIPTION_BEARER = 'synthetic-video-bridge-token';
  delete process.env.NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL;
  delete process.env.ANTHROPIC_BASE_URL;
});

afterEach(() => {
  delete process.env.NANOCLAW_VIDEO_TRANSCRIPTION_BEARER;
  globalThis.fetch = originalFetch;
  delete process.env.NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL;
  delete process.env.ANTHROPIC_BASE_URL;
});

describe('video transcription MCP tools with a retired capability declaration', () => {
  afterEach(() => {
    delete process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
  });

  test('an old local_whisper entry does not stop transcribe_video from reaching the host', async () => {
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'local_whisper';
    installFetch((url) => {
      expect(url).toContain('/video-transcription/transcribe');
      return { status: 'queued', job_id: 'job-1', queue_position: 1, poll_after_sec: 5, message: 'queued' };
    });

    const result = await handleTranscribeVideo({ url: 'BV1xx411c7mD' });
    expect(result.isError).toBeUndefined();
  });
});

describe('video transcription MCP tools', () => {
  test('transcribe_video forwards a Bilibili input to the derived host endpoint', async () => {
    process.env.ANTHROPIC_BASE_URL = 'http://192.0.2.10:3001/anthropic';
    installFetch((url, init) => {
      expect(url).toBe('http://192.0.2.10:3001/video-transcription/transcribe');
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-video-bridge-token');
      expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
      expect(JSON.parse(String(init?.body))).toEqual({
        url: 'BV1xx411c7mD',
        language: 'ja',
        return_text_if_small: false,
      });
      return { status: 'queued', job_id: 'job-1' };
    });

    const legacyInput = { url: 'BV1xx411c7mD', language: 'ja' as const, model: 'medium', return_text_if_small: false };
    const result = await handleTranscribeVideo(legacyInput);

    expect(resultText(result)).toBe(JSON.stringify({ status: 'queued', job_id: 'job-1' }));
  });

  test('transcribe_video forwards a YouTube short URL unchanged to the host', async () => {
    installFetch((url, init) => {
      expect(url).toBe('http://host.docker.internal:3001/video-transcription/transcribe');
      expect(JSON.parse(String(init?.body))).toEqual({ url: 'https://youtu.be/TTCDLykCk5I?si=r3Ux5iNdsJodISZW' });
      return { status: 'queued', job_id: 'job-yt' };
    });

    const result = await handleTranscribeVideo({
      url: 'https://youtu.be/TTCDLykCk5I?si=r3Ux5iNdsJodISZW',
    });

    expect(resultText(result)).toBe(JSON.stringify({ status: 'queued', job_id: 'job-yt' }));
  });

  test('get_video_transcription_job forwards job id to overridden host endpoint', async () => {
    process.env.NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL = 'http://127.0.0.1:3999/video-transcription/';
    installFetch((url, init) => {
      expect(url).toBe('http://127.0.0.1:3999/video-transcription/jobs/job-abc');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-video-bridge-token');
      return { status: 'ready', transcript_id: 'tx' };
    });

    const result = await handleGetVideoTranscriptionJob({ job_id: 'job-abc' });

    expect(resultText(result)).toBe(JSON.stringify({ status: 'ready', transcript_id: 'tx' }));
  });

  test('read_video_transcript validates offsets and forwards query parameters', async () => {
    installFetch((url, init) => {
      expect(url).toBe(
        'http://host.docker.internal:3001/video-transcription/transcripts/tx-1?format=srt&offset=0&limit=12000',
      );
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-video-bridge-token');
      return { transcript_id: 'tx-1', text: 'hello' };
    });

    const result = await handleReadVideoTranscript({
      transcript_id: 'tx-1',
      format: 'srt',
      offset: -10,
      limit: 999999,
    });

    expect(resultText(result)).toBe(JSON.stringify({ transcript_id: 'tx-1', text: 'hello' }));
  });

  test('returns tool errors for invalid input and host HTTP failures', async () => {
    const bad = await handleTranscribeVideo({ url: '' });
    expect(bad.isError).toBe(true);
    expect(resultText(bad)).toContain('url is required');

    installFetch(() => ({ error: 'nope' }), { status: 503 });
    const failed = await handleGetVideoTranscriptionJob({ job_id: 'job-1' });
    expect(failed.isError).toBe(true);
    expect(resultText(failed)).toContain('host video transcription endpoint returned HTTP 503');
  });

  test('does not send anonymous requests when the bridge token is missing', async () => {
    delete process.env.NANOCLAW_VIDEO_TRANSCRIPTION_BEARER;
    const fetch = mock(async () => new Response('{}'));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    for (const result of [
      await handleTranscribeVideo({ url: 'BV1xx411c7mD' }),
      await handleGetVideoTranscriptionJob({ job_id: 'job-1' }),
      await handleReadVideoTranscript({ transcript_id: 'tx-1' }),
    ]) {
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('authentication is unavailable');
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
