import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { videoTranscriptionSettings } from './host-context.js';
import { VideoTranscriptionStore } from './store.js';
import { GeminiTranscriptionEngine, transcriptFiles, type TranscriptionEngine } from './engine.js';
import type { VideoTranscriptionLanguage } from './types.js';

export type LocalAudioTranscriptionEngine = Pick<
  TranscriptionEngine,
  'name' | 'model' | 'unavailableReason' | 'transcribeAudioFile'
>;

export function contentHashForAudio(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface TranscribeLocalAudioInput {
  audioPath: string;
  contentHash: string;
  tmpDir: string;
  store: VideoTranscriptionStore;
  engine: LocalAudioTranscriptionEngine;
  language?: VideoTranscriptionLanguage | null;
  maxDurationSec: number;
}

export type TranscribeLocalAudioResult =
  | { status: 'ready'; text: string; durationSec: number; cached: boolean }
  | {
      status: 'rejected';
      reason: 'not_configured' | 'duration_limit' | 'transcription_failed';
      message: string;
    };

export async function transcribeLocalAudioFile(input: TranscribeLocalAudioInput): Promise<TranscribeLocalAudioResult> {
  const language: VideoTranscriptionLanguage = input.language ?? 'auto';
  const model = input.engine.model();

  const cache = input.store.readLocalAudioCache(input.contentHash, input.engine.name, model, language);
  if (cache.status === 'hit')
    return { status: 'ready', text: cache.text.trim(), durationSec: cache.durationSec, cached: true };

  const unavailable = input.engine.unavailableReason();
  if (unavailable) return { status: 'rejected', reason: 'not_configured', message: unavailable };

  try {
    const result = await input.engine.transcribeAudioFile({
      audioPath: input.audioPath,
      language,
      tmpDir: input.tmpDir,
      maxDurationSec: input.maxDurationSec,
    });
    if ('status' in result)
      return {
        status: 'rejected',
        reason: 'duration_limit',
        message: `${Math.round(result.durationSec)}s exceeds ${input.maxDurationSec}s`,
      };
    const files = transcriptFiles(result, { model, language });
    const text = files.text.trim();
    input.store.writeLocalAudioTranscript({
      contentHash: input.contentHash,
      engine: input.engine.name,
      model,
      language,
      durationSec: result.durationSec,
      ...files,
    });
    return { status: 'ready', text, durationSec: result.durationSec, cached: false };
  } catch (err) {
    return { status: 'rejected', reason: 'transcription_failed', message: errMessage(err) };
  }
}

export function videoTranscriptionCacheRoot(settings: HostExtensionSettings): string {
  return (
    settings.get('NANOCLAW_VIDEO_TRANSCRIPTION_CACHE_DIR', { source: 'process' }) ??
    path.resolve('cache', 'video-transcripts')
  );
}

let sharedRuntime: { store: VideoTranscriptionStore; engine: TranscriptionEngine } | null = null;

export function getSharedVideoTranscriptionRuntime(): {
  store: VideoTranscriptionStore;
  engine: TranscriptionEngine;
} {
  if (!sharedRuntime) {
    const settings = videoTranscriptionSettings.get();
    sharedRuntime = {
      store: new VideoTranscriptionStore(videoTranscriptionCacheRoot(settings)),
      engine: new GeminiTranscriptionEngine(settings),
    };
  }
  return sharedRuntime;
}

export async function transcribeInboundAudioBytes(input: {
  audioBytes: Buffer;
  language?: VideoTranscriptionLanguage | null;
  maxDurationSec: number;
  fileExtension?: string;
}): Promise<TranscribeLocalAudioResult> {
  const { store, engine } = getSharedVideoTranscriptionRuntime();
  const contentHash = contentHashForAudio(input.audioBytes);

  const cache = store.readLocalAudioCache(contentHash, engine.name, engine.model(), input.language ?? 'auto');
  if (cache.status === 'hit')
    return { status: 'ready', text: cache.text.trim(), durationSec: cache.durationSec, cached: true };

  const ext = normalizeExtension(input.fileExtension);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-inbound-audio-'));
  try {
    const audioPath = path.join(tmpDir, `audio${ext}`);
    fs.writeFileSync(audioPath, input.audioBytes);
    return await transcribeLocalAudioFile({
      audioPath,
      contentHash,
      tmpDir,
      store,
      engine,
      language: input.language ?? 'auto',
      maxDurationSec: input.maxDurationSec,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function normalizeExtension(ext: string | undefined): string {
  if (!ext) return '.m4a';
  const trimmed = ext.startsWith('.') ? ext : `.${ext}`;
  return /^\.[A-Za-z0-9]{1,8}$/.test(trimmed) ? trimmed : '.m4a';
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
