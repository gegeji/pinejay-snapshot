import fs from 'node:fs';
import path from 'node:path';

import { canonicalizeVideoUrl, type VideoPlatform } from './video-url.js';
import { VideoTranscriptionStore } from './store.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { resolveB23ShortUrl } from './bilibili-audio.js';
import { transcriptFiles, type TranscriptionEngine } from './engine.js';
import {
  VIDEO_TRANSCRIPTION_DEFAULT_LANGUAGE,
  type TranscribeSubmitResponse,
  type VideoJobPhase,
  type VideoTranscriptMetadata,
  type VideoTranscriptionJobResponse,
  type VideoTranscriptionLanguage,
  type VideoTranscriptionModel,
} from './types.js';

export type VideoTranscriptionEngineRuntime = Pick<
  TranscriptionEngine,
  'name' | 'model' | 'unavailableReason' | 'transcribeVideo'
>;

export type ShortUrlResolver = (url: string, signal?: AbortSignal) => Promise<string>;

export class VideoTranscriptUnavailableError extends Error {
  constructor(readonly transcriptId: string) {
    super(`unknown transcript_id ${transcriptId}; submit the video URL again to read it`);
    this.name = 'VideoTranscriptUnavailableError';
  }
}

export interface VideoTranscriptionJobManagerOptions {
  store: VideoTranscriptionStore;
  engine: VideoTranscriptionEngineRuntime;
  now?: () => Date;
  idGenerator?: () => string;
  resolveShortUrl?: ShortUrlResolver;
  shutdownTimeoutMs?: number;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const MANAGER_STOPPED_MESSAGE = 'shutdown: video transcription manager stopped';
const QUEUED_JOB_STOPPED_MESSAGE = 'shutdown: queued video transcription job cancelled before start';

type InternalJob = {
  id: string;
  agentGroupId: string;
  canonicalUrl: string;
  urlHash: string;
  platform: VideoPlatform;
  videoId: string;
  language: VideoTranscriptionLanguage;
  model: VideoTranscriptionModel;
  status: 'queued' | 'running' | 'ready' | 'failed';
  progress?: { phase: VideoJobPhase; message?: string };
  transcriptId?: string;
  error?: string;
  createdAtMs: number;
  phaseStartedAtMs?: number;
  durationSec?: number;
};

export class VideoTranscriptionJobManager {
  private readonly store: VideoTranscriptionStore;
  private readonly engine: VideoTranscriptionEngineRuntime;
  private readonly now: () => Date;
  private readonly idGenerator: () => string;
  private readonly resolveShortUrl: ShortUrlResolver;
  private readonly shutdownTimeoutMs: number;
  private readonly jobs = new Map<string, InternalJob>();
  private readonly transcriptReaders = new Map<string, Set<string>>();
  private readonly queue: string[] = [];
  private readonly stopController = new AbortController();
  private readonly submissions = new Set<Promise<TranscribeSubmitResponse>>();
  private accepting = true;
  private running = false;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private pumpRun: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(options: VideoTranscriptionJobManagerOptions) {
    this.store = options.store;
    this.engine = options.engine;
    this.now = options.now ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? (() => newId('job'));
    this.resolveShortUrl = options.resolveShortUrl ?? resolveB23ShortUrl;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.store.cleanup(this.cleanupOptions());
  }

  submit(
    url: string,
    options: {
      language?: VideoTranscriptionLanguage;
      return_text_if_small?: boolean;
    },
    agentGroupId: string,
  ): Promise<TranscribeSubmitResponse> {
    if (!this.accepting) return Promise.resolve(stoppedSubmitResponse());
    const submission = this.submitAccepted(url, options, agentGroupId);
    this.submissions.add(submission);
    void submission.then(
      () => this.submissions.delete(submission),
      () => this.submissions.delete(submission),
    );
    return submission;
  }

  stop(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.stopPromise) return this.stopPromise;

    this.accepting = false;
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }

    for (const jobId of this.queue.splice(0)) {
      const job = this.jobs.get(jobId);
      if (!job || job.status !== 'queued') continue;
      job.status = 'failed';
      job.error = QUEUED_JOB_STOPPED_MESSAGE;
      this.writeJobSnapshot(job);
    }

    this.stopController.abort(new Error(MANAGER_STOPPED_MESSAGE));
    const work: Promise<unknown>[] = [...this.submissions];
    if (this.pumpRun) work.push(this.pumpRun);
    const drain = Promise.allSettled(work).then((results) => {
      const failures = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      if (failures.length > 0) throw new AggregateError(failures, 'video transcription shutdown failed');
    });
    this.stopPromise = waitForShutdown(drain, options.timeoutMs ?? this.shutdownTimeoutMs);
    return this.stopPromise;
  }

  private async submitAccepted(
    url: string,
    options: {
      language?: VideoTranscriptionLanguage;
      return_text_if_small?: boolean;
    },
    agentGroupId: string,
  ): Promise<TranscribeSubmitResponse> {
    let canonical;
    try {
      canonical = canonicalizeVideoUrl(url);
    } catch (err) {
      if (!isOpaqueB23ShortUrl(url)) {
        return {
          status: 'rejected',
          reason: 'unsupported_url',
          message: errMessage(err),
        };
      }
      try {
        const resolvedUrl = await this.resolveShortUrl(url.trim(), this.stopController.signal);
        if (!this.accepting) return stoppedSubmitResponse();
        canonical = canonicalizeVideoUrl(resolvedUrl);
      } catch (resolveErr) {
        if (!this.accepting) return stoppedSubmitResponse();
        return {
          status: 'rejected',
          reason: 'unsupported_url',
          message: `unsupported_url: failed to resolve b23.tv short link (${errMessage(resolveErr)})`,
        };
      }
    }
    const language = parseLanguage(options.language);
    const model = this.engine.model();

    this.store.cleanup(this.cleanupOptions());
    const cache = this.store.readCache(canonical.canonicalUrl, this.engine.name, model, language);
    if (cache.status === 'hit') {
      this.grantTranscript(cache.metadata.transcript_id, agentGroupId);
      return readyResponse(cache.metadata, options.return_text_if_small !== false ? cache.text : undefined);
    }
    if (cache.status === 'corrupt') this.store.deleteUrlCache(cache.urlHash);

    const unavailable = this.engine.unavailableReason();
    if (unavailable) return { status: 'rejected', reason: 'not_configured', message: unavailable };

    const paths = this.store.pathsFor({
      canonicalUrl: canonical.canonicalUrl,
      engine: this.engine.name,
      model,
      language,
    });
    const job: InternalJob = {
      id: this.idGenerator(),
      agentGroupId,
      canonicalUrl: canonical.canonicalUrl,
      urlHash: paths.urlHash,
      platform: canonical.platform,
      videoId: canonical.videoId,
      language,
      model,
      status: 'queued',
      createdAtMs: this.now().getTime(),
    };
    this.jobs.set(job.id, job);
    this.queue.push(job.id);
    this.schedulePump();
    return {
      status: 'queued',
      job_id: job.id,
      queue_position: this.queue.length,
      poll_after_sec: 5,
      message:
        'Video transcription queued. This may take several minutes for long videos. Poll get_video_transcription_job until ready; queued/running means it is still working, not stuck.',
    };
  }

  getJob(jobId: string, agentGroupId: string): VideoTranscriptionJobResponse {
    const job = this.jobs.get(jobId);
    if (!job || job.agentGroupId !== agentGroupId) return { status: 'failed', error: 'unknown job_id' };
    return this.jobResponse(job);
  }

  private jobResponse(job: InternalJob): VideoTranscriptionJobResponse {
    if (job.status === 'ready') return { status: 'ready', transcript_id: job.transcriptId };
    if (job.status === 'failed') return { status: 'failed', error: job.error };
    return { status: job.status, progress: this.progressFor(job), poll_after_sec: job.status === 'running' ? 15 : 5 };
  }

  readTranscript(
    transcriptId: string,
    input: { format?: 'text' | 'srt' | 'json'; offset?: number; limit?: number },
    agentGroupId: string,
  ) {
    if (!this.transcriptReaders.get(transcriptId)?.has(agentGroupId))
      throw new VideoTranscriptUnavailableError(transcriptId);
    return this.store.readTranscript(transcriptId, input);
  }

  private grantTranscript(transcriptId: string, agentGroupId: string): void {
    const readers = this.transcriptReaders.get(transcriptId) ?? new Set<string>();
    readers.add(agentGroupId);
    this.transcriptReaders.set(transcriptId, readers);
  }

  private cleanupOptions(): { keepTmpJobIds: ReadonlySet<string> } {
    const live = new Set<string>();
    for (const job of this.jobs.values()) if (job.status === 'running') live.add(job.id);
    return { keepTmpJobIds: live };
  }

  private schedulePump(): void {
    if (!this.accepting || this.running || this.pumpTimer) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      if (!this.accepting) return;
      const pumpRun = this.pump();
      this.pumpRun = pumpRun;
      void pumpRun.then(
        () => {
          if (this.pumpRun === pumpRun) this.pumpRun = null;
        },
        () => {
          if (this.pumpRun === pumpRun) this.pumpRun = null;
        },
      );
    }, 0);
  }

  private async pump(): Promise<void> {
    if (!this.accepting || this.running) return;
    const jobId = this.queue.shift();
    if (!jobId) return;
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.running = true;
    job.status = 'running';
    job.phaseStartedAtMs = this.now().getTime();
    try {
      await this.runJob(job);
    } catch (err) {
      job.status = 'failed';
      job.error = stoppedJobError(err, this.stopController.signal.aborted);
      this.writeJobSnapshot(job);
    } finally {
      this.store.removeTempDir(job.urlHash, job.id);
      this.running = false;
      this.store.cleanup(this.cleanupOptions());
      if (this.accepting && this.queue.length > 0) this.schedulePump();
    }
  }

  private async runJob(job: InternalJob): Promise<void> {
    const tmpDir = this.store.createTempDir(job.urlHash, job.id);
    const signal = this.stopController.signal;
    throwIfAborted(signal);
    const result = await this.engine.transcribeVideo({
      video: { platform: job.platform, videoId: job.videoId, canonicalUrl: job.canonicalUrl },
      language: job.language,
      tmpDir,
      signal,
      onProgress: (phase, message) => this.setProgress(job, phase, message),
    });
    throwIfAborted(signal);
    const duration = result.durationSec;
    job.durationSec = duration;
    this.setProgress(job, 'writing_cache', 'Writing transcript cache and cleaning temporary audio files.');
    const paths = this.store.pathsFor({
      canonicalUrl: job.canonicalUrl,
      engine: this.engine.name,
      model: job.model,
      language: job.language,
    });
    const metadata = this.store.buildMetadata({
      transcript_id: paths.transcriptId,
      canonical_url: job.canonicalUrl,
      url_hash: job.urlHash,
      platform: job.platform,
      video_id: job.videoId,
      title: null,
      duration_sec: duration,
      language: job.language,
      model: job.model,
      engine: this.engine.name,
      source: { extractor: job.platform === 'youtube' ? 'gemini-url' : 'bilibili-api' },
    });
    this.store.writeTranscript(metadata, transcriptFiles(result, { model: job.model, language: job.language }));
    job.status = 'ready';
    job.transcriptId = metadata.transcript_id;
    this.grantTranscript(metadata.transcript_id, job.agentGroupId);
    this.writeJobSnapshot(job);
  }

  private setProgress(job: InternalJob, phase: VideoJobPhase, message?: string): void {
    job.phaseStartedAtMs = this.now().getTime();
    job.progress = { phase, message };
  }

  private progressFor(job: InternalJob): { phase: VideoJobPhase; message?: string } | undefined {
    if (!job.progress) return undefined;
    if (job.status === 'running' && job.progress.phase === 'transcribing') {
      const elapsedSec = Math.max(0, Math.round((this.now().getTime() - job.createdAtMs) / 1000));
      return { ...job.progress, message: `${job.progress.message ?? 'Transcribing.'} ${transcribingNote(elapsedSec)}` };
    }
    return job.progress;
  }

  private writeJobSnapshot(job: InternalJob): void {
    try {
      const urlDir = path.join(this.store.rootDir, job.urlHash);
      fs.mkdirSync(urlDir, { recursive: true });
      fs.writeFileSync(path.join(urlDir, `job-${job.id}.json`), JSON.stringify(this.jobResponse(job), null, 2));
    } catch {}
  }
}

function readyResponse(metadata: VideoTranscriptMetadata, text: string | undefined): TranscribeSubmitResponse {
  const response: TranscribeSubmitResponse = {
    status: 'ready',
    transcript_id: metadata.transcript_id,
    title: metadata.title,
    duration_sec: metadata.duration_sec,
    language: metadata.language,
    model: metadata.model,
    read_hint: 'Use read_video_transcript with this transcript_id for long transcripts.',
  };
  if (text !== undefined && text.length <= 12000) response.text = text;
  return response;
}

function isOpaqueB23ShortUrl(input: string): boolean {
  try {
    const url = new URL(input.trim());
    return url.hostname.toLowerCase() === 'b23.tv';
  } catch {
    return false;
  }
}

function transcribingNote(elapsedSec: number): string {
  return `Elapsed ${elapsedSec}s. Long videos take a few minutes and the job is not stuck. Poll again later instead of retrying or spawning another job.`;
}

function parseLanguage(raw: unknown): VideoTranscriptionLanguage {
  return raw === 'ja' || raw === 'zh' || raw === 'en' || raw === 'auto' ? raw : VIDEO_TRANSCRIPTION_DEFAULT_LANGUAGE;
}

function stoppedSubmitResponse(): TranscribeSubmitResponse {
  return { status: 'rejected', reason: 'shutdown', message: MANAGER_STOPPED_MESSAGE };
}

function stoppedJobError(err: unknown, stopped: boolean): string {
  const raw = errMessage(err);
  if (!stopped || raw === MANAGER_STOPPED_MESSAGE) return raw;
  return `${MANAGER_STOPPED_MESSAGE}; cause: ${raw}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error(MANAGER_STOPPED_MESSAGE);
}

function waitForShutdown(work: Promise<void>, timeoutMs: number): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
    return Promise.reject(new Error(`invalid video transcription shutdown timeout: ${timeoutMs}`));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`video transcription shutdown timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    void work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
