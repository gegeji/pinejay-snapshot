import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VideoTranscriptionEngineRuntime } from './job-manager.js';
import { VideoTranscriptionJobManager } from './job-manager.js';
import { VideoTranscriptionStore } from './store.js';

const GROUP = 'video_group';

type FakeEngine = VideoTranscriptionEngineRuntime;
type TranscribeVideo = FakeEngine['transcribeVideo'];

let tmpDir: string;
let store: VideoTranscriptionStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-video-job-'));
  store = new VideoTranscriptionStore(tmpDir, { now: () => new Date('2026-05-10T00:00:00.000Z') });
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const transcript = (text = 'transcript text', durationSec = 12) => ({
  durationSec,
  segments: [{ start: 0, end: durationSec, text }],
});

function engine(overrides: Partial<FakeEngine> = {}): FakeEngine {
  return {
    name: 'gemini',
    model: () => 'gemini-test',
    unavailableReason: () => null,
    transcribeVideo: async () => transcript(),
    ...overrides,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('VideoTranscriptionJobManager', () => {
  it('returns ready on cache hit without creating a job', async () => {
    const manager = new VideoTranscriptionJobManager({ store, engine: engine() });
    const first = await manager.submit('BV1xx411c7mD', {}, GROUP);
    expect(first.status).toBe('queued');
    await waitUntil(() => first.status === 'queued' && manager.getJob(first.job_id, GROUP).status === 'ready');

    const second = await manager.submit('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=x', {}, GROUP);

    expect(second).toMatchObject({
      status: 'ready',
      transcript_id: '5ead41994208f468-gemini-gemini-test-auto',
      model: 'gemini-test',
      text: 'transcript text\n',
    });
  });

  it('writes text, srt and json with the segment times', async () => {
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine({
        transcribeVideo: async () => ({
          durationSec: 75,
          segments: [
            { start: 0, end: 61.5, text: '第一句' },
            { start: 61.5, end: 75, text: '第二句' },
          ],
        }),
      }),
    });
    const res = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (res.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(res.job_id, GROUP).status === 'ready');
    const id = manager.getJob(res.job_id, GROUP).transcript_id!;

    expect(manager.readTranscript(id, { format: 'text' }, GROUP).text).toBe('第一句\n第二句\n');
    expect(manager.readTranscript(id, { format: 'srt' }, GROUP).text).toBe(
      '1\n00:00:00,000 --> 00:01:01,500\n第一句\n\n2\n00:01:01,500 --> 00:01:15,000\n第二句\n',
    );
    expect(JSON.parse(manager.readTranscript(id, { format: 'json' }, GROUP).text)).toMatchObject({
      engine: 'gemini',
      model: 'gemini-test',
      duration_sec: 75,
      segments: [{ start: 0, end: 61.5, text: '第一句' }, { start: 61.5 }],
    });
  });

  it('refuses a new job when transcription is not configured, but still serves the cache', async () => {
    let reason: string | null = null;
    const transcribeVideo = vi.fn<TranscribeVideo>(async () => transcript());
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine({ unavailableReason: () => reason, transcribeVideo }),
    });
    const first = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (first.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(first.job_id, GROUP).status === 'ready');

    reason = 'no service account';
    expect(await manager.submit('BV1yy411c7mE', {}, GROUP)).toEqual({
      status: 'rejected',
      reason: 'not_configured',
      message: 'no service account',
    });
    expect(await manager.submit('BV1xx411c7mD', {}, GROUP)).toMatchObject({ status: 'ready' });
    expect(transcribeVideo).toHaveBeenCalledTimes(1);
  });

  it('passes the platform and a recognised language hint to the engine', async () => {
    const transcribeVideo = vi.fn<TranscribeVideo>(async () => transcript());
    const manager = new VideoTranscriptionJobManager({ store, engine: engine({ transcribeVideo }) });

    const res = await manager.submit('https://youtu.be/TTCDLykCk5I', { language: 'ja' }, GROUP);
    const odd = await manager.submit('BV1xx411c7mD', { language: '../x' as never }, GROUP);
    if (res.status !== 'queued' || odd.status !== 'queued') throw new Error('expected queued jobs');
    await waitUntil(() => manager.getJob(odd.job_id, GROUP).status === 'ready');

    expect(transcribeVideo.mock.calls[0][0]).toMatchObject({
      video: {
        platform: 'youtube',
        videoId: 'TTCDLykCk5I',
        canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
      },
      language: 'ja',
    });
    expect(transcribeVideo.mock.calls[1][0]).toMatchObject({ video: { platform: 'bilibili' }, language: 'auto' });
  });

  it('creates a queued job on cache miss', async () => {
    const manager = new VideoTranscriptionJobManager({ store, engine: engine() });

    const res = await manager.submit('BV1xx411c7mD', {}, GROUP);

    expect(res).toMatchObject({ status: 'queued', queue_position: 1, poll_after_sec: 5 });
  });

  it('runs only one transcription at a time', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const slow = engine({
      transcribeVideo: async (input) => {
        active++;
        maxActive = Math.max(maxActive, active);
        if (input.video.videoId === 'BV1xx411c7mD') await firstGate;
        active--;
        return transcript('ok');
      },
    });
    const manager = new VideoTranscriptionJobManager({ store, engine: slow });

    const a = await manager.submit('BV1xx411c7mD', {}, GROUP);
    const b = await manager.submit('BV1yy411c7mE', {}, GROUP);
    if (a.status !== 'queued' || b.status !== 'queued') throw new Error('expected queued jobs');
    const aJobId = a.job_id;
    const bJobId = b.job_id;
    await waitUntil(() => manager.getJob(aJobId, GROUP).status === 'running');
    expect(manager.getJob(bJobId, GROUP).status).toBe('queued');
    releaseFirst();
    await waitUntil(
      () => manager.getJob(aJobId, GROUP).status === 'ready' && manager.getJob(bJobId, GROUP).status === 'ready',
    );
    expect(maxActive).toBe(1);
  });

  it('accepts a YouTube long URL and runs the job through the same pipeline', async () => {
    const manager = new VideoTranscriptionJobManager({ store, engine: engine() });

    const res = await manager.submit('https://www.youtube.com/watch?v=TTCDLykCk5I&list=PLAB&t=4s', {}, GROUP);

    if (res.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(res.job_id, GROUP).status === 'ready');
    const ready = manager.getJob(res.job_id, GROUP);
    if (ready.status !== 'ready') throw new Error('expected ready job');
    expect(ready.transcript_id).toMatch(/^[0-9a-f]{16}-gemini-gemini-test-auto$/);
  });

  it('accepts a youtu.be short URL with si tracking', async () => {
    const manager = new VideoTranscriptionJobManager({ store, engine: engine() });

    const res = await manager.submit('https://youtu.be/TTCDLykCk5I?si=r3Ux5iNdsJodISZW', {}, GROUP);

    if (res.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(res.job_id, GROUP).status === 'ready');
  });

  it('reuses the cache across long and short YouTube share surfaces', async () => {
    const manager = new VideoTranscriptionJobManager({ store, engine: engine() });

    const first = await manager.submit('https://www.youtube.com/watch?v=TTCDLykCk5I', {}, GROUP);
    if (first.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(first.job_id, GROUP).status === 'ready');

    const second = await manager.submit('https://youtu.be/TTCDLykCk5I?si=anyTrackingToken', {}, GROUP);

    expect(second.status).toBe('ready');
  });

  it('resolves opaque b23.tv short links before creating the job', async () => {
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine(),
      resolveShortUrl: async (url) => {
        expect(url).toBe('https://b23.tv/CjXDyVQ');
        return 'https://www.bilibili.com/video/BV1RNR4BKE9f/?spm_id_from=share';
      },
    });

    const res = await manager.submit('https://b23.tv/CjXDyVQ', {}, GROUP);

    if (res.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(res.job_id, GROUP).status === 'ready');
    expect(manager.getJob(res.job_id, GROUP)).toMatchObject({
      status: 'ready',
      transcript_id: '8cb14a4a57ef96bc-gemini-gemini-test-auto',
    });
  });

  it('returns explicit wait guidance while a long transcription is running', async () => {
    let current = new Date('2026-05-10T00:00:00.000Z');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine({
        transcribeVideo: async (input) => {
          input.onProgress?.('transcribing', 'Transcribing part 2 of 3 with Gemini.');
          await gate;
          return transcript('ok', 1740);
        },
      }),
      now: () => current,
    });

    const res = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (res.status !== 'queued') throw new Error('expected queued job');
    expect(res.message).toContain('may take several minutes');
    await waitUntil(() => manager.getJob(res.job_id, GROUP).status === 'running');
    current = new Date('2026-05-10T00:01:30.000Z');

    const running = manager.getJob(res.job_id, GROUP);

    expect(running).toMatchObject({
      status: 'running',
      progress: {
        phase: 'transcribing',
        message: expect.stringContaining('part 2 of 3'),
      },
      poll_after_sec: 15,
    });
    expect(running.progress?.message).toContain('90s');
    expect(running.progress?.message).toContain('not stuck');
    release();
  });

  it('fails over-duration jobs and deletes temporary files', async () => {
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine({
        transcribeVideo: async (input) => {
          fs.writeFileSync(path.join(input.tmpDir, 'source.m4a'), 'audio');
          throw new Error('duration_limit: 5401s exceeds 5400s');
        },
      }),
    });
    const res = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (res.status !== 'queued') throw new Error('expected queued job');
    const jobId = res.job_id;

    await waitUntil(() => manager.getJob(jobId, GROUP).status === 'failed');

    expect(manager.getJob(jobId, GROUP)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('duration_limit'),
    });
    expect(fs.existsSync(path.join(tmpDir, '5ead41994208f468', `tmp-${jobId}`))).toBe(false);
  });

  it('deletes corrupt cache and creates a fresh job', async () => {
    const paths = store.pathsFor({
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
      engine: 'gemini',
      model: 'gemini-test',
      language: 'auto',
    });
    fs.mkdirSync(paths.variantDir, { recursive: true });
    fs.writeFileSync(paths.metadataPath, '{"transcript_id":"bad"}');
    const manager = new VideoTranscriptionJobManager({ store, engine: engine() });

    const res = await manager.submit('BV1xx411c7mD', {}, GROUP);

    if (res.status !== 'queued') throw new Error('expected queued job');
    await waitUntil(() => manager.getJob(res.job_id, GROUP).status === 'ready');
    expect(fs.existsSync(paths.textPath)).toBe(true);
  });

  it('cancels queued jobs and rejects new submissions after stop', async () => {
    const transcribeVideo = vi.fn<TranscribeVideo>(async () => transcript());
    const unavailableReason = vi.fn(() => null);
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine({ transcribeVideo, unavailableReason }),
    });
    const queued = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (queued.status !== 'queued') throw new Error('expected queued job');

    await manager.stop({ timeoutMs: 100 });

    expect(manager.getJob(queued.job_id, GROUP)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('cancelled before start'),
    });
    expect(transcribeVideo).not.toHaveBeenCalled();
    await expect(manager.submit('BV1yy411c7mE', {}, GROUP)).resolves.toMatchObject({
      status: 'rejected',
      reason: 'shutdown',
    });
    expect(unavailableReason).toHaveBeenCalledTimes(1);
  });

  it('aborts the active command, joins it, and preserves its raw failure', async () => {
    let activeSignal: AbortSignal | undefined;
    let started!: () => void;
    const activeStarted = new Promise<void>((resolve) => (started = resolve));
    const transcribeVideo = vi.fn<TranscribeVideo>(async ({ signal }) => {
      activeSignal = signal;
      started();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => setTimeout(() => reject(new Error('ffmpeg aborted by test')), 10), {
          once: true,
        });
      });
    });
    const manager = new VideoTranscriptionJobManager({ store, engine: engine({ transcribeVideo }) });
    const active = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (active.status !== 'queued') throw new Error('expected queued job');
    await activeStarted;
    const queued = await manager.submit('BV1yy411c7mE', {}, GROUP);
    if (queued.status !== 'queued') throw new Error('expected queued job');
    await new Promise((resolve) => setTimeout(resolve, 0));

    await manager.stop({ timeoutMs: 100 });

    expect(activeSignal?.aborted).toBe(true);
    expect(manager.getJob(active.job_id, GROUP)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('shutdown: video transcription manager stopped'),
    });
    expect(manager.getJob(active.job_id, GROUP).error).toContain('ffmpeg aborted by test');
    expect(manager.getJob(queued.job_id, GROUP)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('cancelled before start'),
    });
    expect(transcribeVideo).toHaveBeenCalledTimes(1);
  });

  it('reports an unclean stop when active work ignores cancellation past the deadline', async () => {
    let started!: () => void;
    let release!: () => void;
    const activeStarted = new Promise<void>((resolve) => (started = resolve));
    const blocked = new Promise<ReturnType<typeof transcript>>((resolve) => (release = () => resolve(transcript())));
    const manager = new VideoTranscriptionJobManager({
      store,
      engine: engine({
        transcribeVideo: async () => {
          started();
          return blocked;
        },
      }),
    });
    const active = await manager.submit('BV1xx411c7mD', {}, GROUP);
    if (active.status !== 'queued') throw new Error('expected queued job');
    await activeStarted;
    vi.useFakeTimers();

    const stopping = manager.stop({ timeoutMs: 1_000 });
    const timedOut = expect(stopping).rejects.toThrow('shutdown timed out after 1000ms');
    expect(manager.stop()).toBe(stopping);
    await vi.advanceTimersByTimeAsync(1_000);
    await timedOut;

    vi.useRealTimers();
    release();
    await waitUntil(() => manager.getJob(active.job_id, GROUP).status === 'failed');
    expect(manager.getJob(active.job_id, GROUP).error).toContain('shutdown: video transcription manager stopped');
  });
});
