import fs from 'node:fs';
import path from 'node:path';

import { videoUrlHash } from './video-url.js';
import {
  VIDEO_TRANSCRIPTION_CACHE_TTL_DAYS,
  VIDEO_TRANSCRIPTION_DEFAULT_READ_LIMIT,
  type LocalAudioTranscriptMetadata,
  type VideoTranscriptFormat,
  type VideoTranscriptMetadata,
  type VideoTranscriptionEngineName,
  type VideoTranscriptionLanguage,
  type VideoTranscriptionModel,
} from './types.js';

const LOCAL_AUDIO_PSEUDO_URL_PREFIX = 'attachment:sha256:';

export interface VideoTranscriptPaths {
  urlHash: string;
  transcriptId: string;
  urlDir: string;
  variantDir: string;
  metadataPath: string;
  textPath: string;
  srtPath: string;
  jsonPath: string;
}

export interface VideoTranscriptionStoreOptions {
  now?: () => Date;
}

export type CacheReadResult =
  | { status: 'miss'; urlHash: string }
  | { status: 'corrupt'; urlHash: string }
  | { status: 'hit'; metadata: VideoTranscriptMetadata; text: string };

export class VideoTranscriptionStore {
  private readonly now: () => Date;

  constructor(
    readonly rootDir: string,
    options: VideoTranscriptionStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  pathsFor(input: {
    canonicalUrl: string;
    engine: VideoTranscriptionEngineName;
    model: VideoTranscriptionModel;
    language: VideoTranscriptionLanguage;
  }): VideoTranscriptPaths {
    const urlHash = videoUrlHash(input.canonicalUrl);
    const variant = `${safeSegment(input.engine)}-${safeSegment(input.model)}-${safeSegment(input.language)}`;
    const transcriptId = `${urlHash}-${variant}`;
    const urlDir = path.join(this.rootDir, urlHash);
    const variantDir = path.join(urlDir, variant);
    return {
      urlHash,
      transcriptId,
      urlDir,
      variantDir,
      metadataPath: path.join(variantDir, 'metadata.json'),
      textPath: path.join(variantDir, 'transcript.txt'),
      srtPath: path.join(variantDir, 'transcript.srt'),
      jsonPath: path.join(variantDir, 'transcript.json'),
    };
  }

  readCache(
    canonicalUrl: string,
    engine: VideoTranscriptionEngineName,
    model: VideoTranscriptionModel,
    language: VideoTranscriptionLanguage,
  ): CacheReadResult {
    const paths = this.pathsFor({ canonicalUrl, engine, model, language });
    if (!fs.existsSync(paths.metadataPath)) return { status: 'miss', urlHash: paths.urlHash };
    try {
      const metadata = JSON.parse(fs.readFileSync(paths.metadataPath, 'utf8')) as VideoTranscriptMetadata;
      if (new Date(metadata.expires_at).getTime() < this.now().getTime())
        return { status: 'miss', urlHash: paths.urlHash };
      for (const p of [paths.textPath, paths.srtPath, paths.jsonPath]) {
        if (!fs.existsSync(p)) return { status: 'corrupt', urlHash: paths.urlHash };
      }
      return { status: 'hit', metadata, text: fs.readFileSync(paths.textPath, 'utf8') };
    } catch {
      return { status: 'corrupt', urlHash: paths.urlHash };
    }
  }

  writeTranscript(metadata: VideoTranscriptMetadata, files: { text: string; srt: string; json: string }): void {
    const paths = this.pathsFor({
      canonicalUrl: metadata.canonical_url,
      engine: metadata.engine,
      model: metadata.model,
      language: metadata.language,
    });
    fs.mkdirSync(paths.variantDir, { recursive: true });
    fs.writeFileSync(paths.textPath, files.text);
    fs.writeFileSync(paths.srtPath, files.srt);
    fs.writeFileSync(paths.jsonPath, files.json);
    fs.writeFileSync(paths.metadataPath, JSON.stringify(metadata, null, 2));
  }

  pseudoUrlForContentHash(contentHash: string): string {
    return `${LOCAL_AUDIO_PSEUDO_URL_PREFIX}${contentHash}`;
  }

  readLocalAudioCache(
    contentHash: string,
    engine: VideoTranscriptionEngineName,
    model: VideoTranscriptionModel,
    language: VideoTranscriptionLanguage,
  ): { status: 'miss' | 'corrupt' } | { status: 'hit'; text: string; durationSec: number } {
    const result = this.readCache(this.pseudoUrlForContentHash(contentHash), engine, model, language);
    if (result.status !== 'hit') return { status: result.status };
    const durationSec = (result.metadata as unknown as LocalAudioTranscriptMetadata).duration_sec;
    return { status: 'hit', text: result.text, durationSec };
  }

  writeLocalAudioTranscript(input: {
    contentHash: string;
    engine: VideoTranscriptionEngineName;
    model: VideoTranscriptionModel;
    language: VideoTranscriptionLanguage;
    durationSec: number;
    text: string;
    srt: string;
    json: string;
  }): void {
    const paths = this.pathsFor({
      canonicalUrl: this.pseudoUrlForContentHash(input.contentHash),
      engine: input.engine,
      model: input.model,
      language: input.language,
    });
    const created = this.now();
    const expires = new Date(created.getTime() + VIDEO_TRANSCRIPTION_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000);
    const metadata: LocalAudioTranscriptMetadata = {
      transcript_id: paths.transcriptId,
      content_hash: input.contentHash,
      duration_sec: input.durationSec,
      language: input.language,
      model: input.model,
      engine: input.engine,
      created_at: created.toISOString(),
      expires_at: expires.toISOString(),
      source: { extractor: 'local-attachment' },
      files: { text: 'transcript.txt', srt: 'transcript.srt', json: 'transcript.json' },
    };
    fs.mkdirSync(paths.variantDir, { recursive: true });
    fs.writeFileSync(paths.textPath, input.text);
    fs.writeFileSync(paths.srtPath, input.srt);
    fs.writeFileSync(paths.jsonPath, input.json);
    fs.writeFileSync(paths.metadataPath, JSON.stringify(metadata, null, 2));
  }

  readTranscript(
    transcriptId: string,
    input: { format?: VideoTranscriptFormat; offset?: number; limit?: number } = {},
  ): {
    transcript_id: string;
    format: VideoTranscriptFormat;
    offset: number;
    limit: number;
    next_offset: number | null;
    text: string;
  } {
    const format = input.format ?? 'text';
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const limit = Math.max(1, Math.min(50000, Math.trunc(input.limit ?? VIDEO_TRANSCRIPTION_DEFAULT_READ_LIMIT)));
    const filePath = this.pathForTranscriptId(transcriptId, format);
    const all = fs.readFileSync(filePath, 'utf8');
    const text = all.slice(offset, offset + limit);
    const next = offset + text.length < all.length ? offset + text.length : null;
    return { transcript_id: transcriptId, format, offset, limit, next_offset: next, text };
  }

  createTempDir(urlHash: string, jobId: string): string {
    const dir = path.join(this.rootDir, safeSegment(urlHash), `tmp-${safeSegment(jobId)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  removeTempDir(urlHash: string, jobId: string): void {
    fs.rmSync(path.join(this.rootDir, safeSegment(urlHash), `tmp-${safeSegment(jobId)}`), {
      recursive: true,
      force: true,
    });
  }

  deleteUrlCache(urlHash: string): void {
    fs.rmSync(path.join(this.rootDir, safeSegment(urlHash)), { recursive: true, force: true });
  }

  cleanup(options: { keepTmpJobIds?: ReadonlySet<string> } = {}): { deletedExpired: number; deletedTmp: number } {
    fs.mkdirSync(this.rootDir, { recursive: true });
    const keepTmpDirNames = new Set([...(options.keepTmpJobIds ?? [])].map((jobId) => `tmp-${safeSegment(jobId)}`));
    let deletedExpired = 0;
    let deletedTmp = 0;
    for (const hash of fs.readdirSync(this.rootDir)) {
      const urlDir = path.join(this.rootDir, hash);
      if (!fs.statSync(urlDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const entry of fs.readdirSync(urlDir)) {
        const full = path.join(urlDir, entry);
        if (!fs.statSync(full, { throwIfNoEntry: false })?.isDirectory()) continue;
        if (entry.startsWith('tmp-')) {
          if (keepTmpDirNames.has(entry)) continue;
          fs.rmSync(full, { recursive: true, force: true });
          deletedTmp++;
          continue;
        }
        const metadataPath = path.join(full, 'metadata.json');
        if (!fs.existsSync(metadataPath)) continue;
        try {
          const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as VideoTranscriptMetadata;
          if (new Date(metadata.expires_at).getTime() < this.now().getTime()) {
            fs.rmSync(full, { recursive: true, force: true });
            deletedExpired++;
          }
        } catch {
          fs.rmSync(full, { recursive: true, force: true });
          deletedExpired++;
        }
      }
      if (fs.existsSync(urlDir) && fs.readdirSync(urlDir).length === 0)
        fs.rmSync(urlDir, { recursive: true, force: true });
    }
    return { deletedExpired, deletedTmp };
  }

  buildMetadata(input: Omit<VideoTranscriptMetadata, 'created_at' | 'expires_at' | 'files'>): VideoTranscriptMetadata {
    const created = this.now();
    const expires = new Date(created.getTime() + VIDEO_TRANSCRIPTION_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000);
    return {
      ...input,
      created_at: created.toISOString(),
      expires_at: expires.toISOString(),
      files: { text: 'transcript.txt', srt: 'transcript.srt', json: 'transcript.json' },
    };
  }

  private pathForTranscriptId(transcriptId: string, format: VideoTranscriptFormat): string {
    if (!/^[0-9a-f]{16}-[A-Za-z0-9._-]+$/.test(transcriptId)) throw new Error('invalid transcript_id');
    const [urlHash, ...variantParts] = transcriptId.split('-');
    const variant = variantParts.join('-');
    const file = format === 'text' ? 'transcript.txt' : format === 'srt' ? 'transcript.srt' : 'transcript.json';
    return path.join(this.rootDir, urlHash, variant, file);
  }
}

function safeSegment(value: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error(`unsafe path segment: ${value}`);
  return value;
}
