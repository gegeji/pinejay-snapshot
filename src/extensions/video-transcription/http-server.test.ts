import http from 'node:http';
import { once } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createVideoTranscriptionHttpHandler } from './http-server.js';

class FakeManager {
  async submit(url: string, options: Record<string, unknown>) {
    return {
      status: 'queued',
      job_id: `job-for-${url}`,
      queue_position: 1,
      poll_after_sec: 5,
      message: String(options.language ?? 'auto'),
    };
  }
  getJob(jobId: string) {
    return { status: 'ready', transcript_id: `tx-${jobId}` };
  }
  readTranscript(transcriptId: string, input: Record<string, unknown>) {
    return {
      transcript_id: transcriptId,
      format: input.format ?? 'text',
      offset: input.offset ?? 0,
      limit: input.limit ?? 12000,
      next_offset: null,
      text: 'hello',
    };
  }
}

let authorizeBearer: (bearer: string) => boolean;
let server: http.Server;
let baseUrl: string;
let dnsSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(async () => {
  const dnsModule = await import('node:dns/promises');
  dnsSpy = vi.spyOn(dnsModule.default, 'lookup').mockResolvedValue([{ address: '192.0.2.34', family: 4 }] as never);

  authorizeBearer = () => true;
  server = http.createServer(
    createVideoTranscriptionHttpHandler(new FakeManager(), (bearer) =>
      authorizeBearer(bearer) ? { agentGroupId: 'video_group' } : null,
    ),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  dnsSpy?.mockRestore();
  dnsSpy = null;
});

describe('video transcription HTTP handler', () => {
  it('authorizes normal-group GET and POST while rejecting restricted and missing identities before manager calls', async () => {
    authorizeBearer = (bearer) => bearer === 'normal-group-token';
    const submit = vi.spyOn(FakeManager.prototype, 'submit');
    const getJob = vi.spyOn(FakeManager.prototype, 'getJob');
    try {
      for (const token of ['normal-group-token', 'inspection-group-token', '']) {
        const headers = token ? { authorization: 'Bearer ' + token } : undefined;
        const posted = await fetch(baseUrl + '/video-transcription/transcribe', {
          method: 'POST',
          headers,
          body: JSON.stringify({ url: 'BV1xx411c7mD' }),
        });
        const read = await fetch(baseUrl + '/video-transcription/jobs/sample', { headers });
        expect(posted.status).toBe(token === 'normal-group-token' ? 200 : 403);
        expect(read.status).toBe(token === 'normal-group-token' ? 200 : 403);
      }
      expect(submit).toHaveBeenCalledTimes(1);
      expect(getJob).toHaveBeenCalledTimes(1);
    } finally {
      submit.mockRestore();
      getJob.mockRestore();
    }
  });
  it('accepts POST /video-transcription/transcribe and returns manager JSON', async () => {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const res = await fetch(`${baseUrl}/video-transcription/transcribe`, {
      method: 'POST',
      body: JSON.stringify({ url, language: 'ja' }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      status: 'queued',
      job_id: `job-for-${url}`,
      queue_position: 1,
      poll_after_sec: 5,
      message: 'ja',
    });
  });

  it('accepts a bare BV id without trying to resolve it as a hostname', async () => {
    dnsSpy?.mockClear();
    const res = await fetch(`${baseUrl}/video-transcription/transcribe`, {
      method: 'POST',
      body: JSON.stringify({ url: 'BV1xx411c7mD' }),
    });

    expect(res.status).toBe(200);
    expect(dnsSpy).not.toHaveBeenCalled();
  });

  it('rejects POST whose URL resolves to a private IP (SSRF gate)', async () => {
    const res = await fetch(`${baseUrl}/video-transcription/transcribe`, {
      method: 'POST',
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; reason: string };
    expect(body.error).toBe('unsupported_url');
    expect(body.reason).toBe('private_ip');
  });

  it('returns a job by id', async () => {
    const res = await fetch(`${baseUrl}/video-transcription/jobs/job-123`);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'ready', transcript_id: 'tx-job-123' });
  });

  it('returns transcript chunks with parsed query parameters', async () => {
    const res = await fetch(`${baseUrl}/video-transcription/transcripts/tx-1?format=srt&offset=5&limit=10`);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      transcript_id: 'tx-1',
      format: 'srt',
      offset: 5,
      limit: 10,
      next_offset: null,
      text: 'hello',
    });
  });

  it('validates method, JSON body, and unknown routes', async () => {
    expect((await fetch(`${baseUrl}/video-transcription/transcribe`)).status).toBe(405);
    expect((await fetch(`${baseUrl}/video-transcription/transcribe`, { method: 'POST', body: '{bad' })).status).toBe(
      400,
    );
    expect((await fetch(`${baseUrl}/video-transcription/missing`)).status).toBe(404);
  });
});
