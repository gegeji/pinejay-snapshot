import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createVideoTranscriptionHttpHandler } from './http-server.js';
import { VideoTranscriptionJobManager } from './job-manager.js';
import { VideoTranscriptionStore } from './store.js';

const identities: Record<string, { agentGroupId: string; sessionId: string }> = {
  'bearer-a': { agentGroupId: 'group_a', sessionId: 'sess-a' },
  'bearer-b': { agentGroupId: 'group_b', sessionId: 'sess-b' },
};

let tmpDir: string;
let server: http.Server;
let base: string;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-video-scope-'));
  const store = new VideoTranscriptionStore(tmpDir, { now: () => new Date('2026-05-10T00:00:00.000Z') });
  const manager = new VideoTranscriptionJobManager({
    store,
    engine: {
      name: 'gemini',
      model: () => 'gemini-test',
      unavailableReason: () => null,
      transcribeVideo: async () => ({ durationSec: 12, segments: [{ start: 0, end: 12, text: 'secret transcript' }] }),
    },
  });
  server = http.createServer(
    createVideoTranscriptionHttpHandler(manager, (bearer: string) => identities[bearer] ?? null),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function call(route: string, bearer: string, body?: unknown) {
  const response = await fetch(`${base}/video-transcription${route}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${bearer}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function transcribe(bearer: string): Promise<string> {
  const submitted = await call('/transcribe', bearer, { url: 'BV1xx411c7mD' });
  if (submitted.body.status === 'ready') return submitted.body.transcript_id as string;
  const jobId = submitted.body.job_id as string;
  for (let i = 0; i < 200; i++) {
    const job = await call(`/jobs/${jobId}`, bearer);
    if (job.body.status === 'ready') return job.body.transcript_id as string;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('transcription did not finish');
}

describe('video transcription caller scope', () => {
  it('lets only the submitting group poll the job and read the transcript', async () => {
    const submitted = await call('/transcribe', 'bearer-a', { url: 'BV1xx411c7mD' });
    const jobId = submitted.body.job_id as string;
    expect((await call(`/jobs/${jobId}`, 'bearer-b')).body).toEqual({ status: 'failed', error: 'unknown job_id' });

    const transcriptId = await transcribe('bearer-a');
    const own = await call(`/transcripts/${transcriptId}`, 'bearer-a');
    expect(own.status).toBe(200);
    expect(own.body.text).toBe('secret transcript\n');

    const other = await call(`/transcripts/${transcriptId}`, 'bearer-b');
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toContain('secret transcript');
  });

  it('lets another group read the cached transcript once it submits the same video', async () => {
    const transcriptId = await transcribe('bearer-a');
    expect(await transcribe('bearer-b')).toBe(transcriptId);
    const read = await call(`/transcripts/${transcriptId}`, 'bearer-b');
    expect(read.status).toBe(200);
    expect(read.body.text).toBe('secret transcript\n');
  });
});
