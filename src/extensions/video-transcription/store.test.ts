import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { VideoTranscriptionStore } from './store.js';
import type { VideoTranscriptMetadata } from './types.js';

let tmpDir: string;
let store: VideoTranscriptionStore;

const now = new Date('2026-05-10T00:00:00.000Z');
const metadata: VideoTranscriptMetadata = {
  transcript_id: '5ead41994208f468-gemini-gemini-3.1-flash-lite-auto',
  canonical_url: 'https://www.bilibili.com/video/BV1xx411c7mD/',
  url_hash: '5ead41994208f468',
  platform: 'bilibili',
  video_id: 'BV1xx411c7mD',
  title: 'Test video',
  duration_sec: 42,
  language: 'auto',
  model: 'gemini-3.1-flash-lite',
  engine: 'gemini',
  created_at: now.toISOString(),
  expires_at: new Date('2026-05-17T00:00:00.000Z').toISOString(),
  source: { extractor: 'bilibili-api' },
  files: { text: 'transcript.txt', srt: 'transcript.srt', json: 'transcript.json' },
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-video-store-'));
  store = new VideoTranscriptionStore(tmpDir, { now: () => now });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('VideoTranscriptionStore', () => {
  it('uses a stable hash and variant directory without raw URL path segments', () => {
    const paths = store.pathsFor({
      canonicalUrl: metadata.canonical_url,
      engine: 'gemini',
      model: 'gemini-3.1-flash-lite',
      language: 'auto',
    });

    expect(paths.urlHash).toBe('5ead41994208f468');
    expect(paths.transcriptId).toBe('5ead41994208f468-gemini-gemini-3.1-flash-lite-auto');
    expect(paths.variantDir).toBe(path.join(tmpDir, '5ead41994208f468', 'gemini-gemini-3.1-flash-lite-auto'));
    expect(paths.variantDir).not.toContain('bilibili.com');
  });

  it('returns a cache hit only when metadata and transcript files are complete', () => {
    store.writeTranscript(metadata, {
      text: 'hello transcript',
      srt: '1\n00:00:00,000 --> 00:00:01,000\nhello',
      json: '{"segments":[]}',
    });

    const hit = store.readCache(metadata.canonical_url, 'gemini', 'gemini-3.1-flash-lite', 'auto');

    expect(hit.status).toBe('hit');
    if (hit.status === 'hit') {
      expect(hit.metadata.title).toBe('Test video');
      expect(hit.text).toBe('hello transcript');
    }
  });

  it('reports corrupt cache when metadata exists but transcript text is missing', () => {
    const paths = store.pathsFor({
      canonicalUrl: metadata.canonical_url,
      engine: 'gemini',
      model: 'gemini-3.1-flash-lite',
      language: 'auto',
    });
    fs.mkdirSync(paths.variantDir, { recursive: true });
    fs.writeFileSync(paths.metadataPath, JSON.stringify(metadata));

    expect(store.readCache(metadata.canonical_url, 'gemini', 'gemini-3.1-flash-lite', 'auto')).toEqual({
      status: 'corrupt',
      urlHash: '5ead41994208f468',
    });
  });

  it('reads transcript chunks by character offset and limit', () => {
    store.writeTranscript(metadata, { text: 'abcdefghijklmnopqrstuvwxyz', srt: 'srt', json: '{"ok":true}' });

    expect(store.readTranscript(metadata.transcript_id, { format: 'text', offset: 5, limit: 10 })).toEqual({
      transcript_id: metadata.transcript_id,
      format: 'text',
      offset: 5,
      limit: 10,
      next_offset: 15,
      text: 'fghijklmno',
    });
  });

  it('round-trips a local-audio (content-hash) transcript through the pseudo-URL cache', () => {
    const contentHash = 'f'.repeat(64);
    expect(store.readLocalAudioCache(contentHash, 'gemini', 'gemini-3.1-flash-lite', 'auto')).toEqual({
      status: 'miss',
    });

    store.writeLocalAudioTranscript({
      contentHash,
      engine: 'gemini',
      model: 'gemini-3.1-flash-lite',
      language: 'auto',
      durationSec: 42,
      text: 'inbound voice text',
      srt: '1\n00:00:00,000 --> 00:00:01,000\nhi',
      json: '{"segments":[]}',
    });

    expect(store.readLocalAudioCache(contentHash, 'gemini', 'gemini-3.1-flash-lite', 'auto')).toEqual({
      status: 'hit',
      text: 'inbound voice text',
      durationSec: 42,
    });
    expect(store.pseudoUrlForContentHash(contentHash)).toBe(`attachment:sha256:${contentHash}`);
  });

  it('reports a local-audio cache miss once the entry has expired', () => {
    const contentHash = 'e'.repeat(64);
    const expiredStore = new VideoTranscriptionStore(tmpDir, { now: () => new Date('2026-05-01T00:00:00.000Z') });
    expiredStore.writeLocalAudioTranscript({
      contentHash,
      engine: 'gemini',
      model: 'gemini-3.1-flash-lite',
      language: 'auto',
      durationSec: 10,
      text: 'stale',
      srt: 'srt',
      json: '{}',
    });
    expect(store.readLocalAudioCache(contentHash, 'gemini', 'gemini-3.1-flash-lite', 'auto')).toEqual({
      status: 'miss',
    });
  });

  it('cleanup deletes expired transcript directories and orphan tmp directories', () => {
    store.writeTranscript(
      { ...metadata, expires_at: '2026-05-09T23:59:59.000Z' },
      { text: 'old', srt: 'old', json: '{}' },
    );
    const tmp = store.createTempDir('5ead41994208f468', 'job-1');
    fs.writeFileSync(path.join(tmp, 'audio.m4a'), 'temp');

    const result = store.cleanup();

    expect(result.deletedExpired).toBe(1);
    expect(result.deletedTmp).toBe(1);
    expect(fs.existsSync(path.join(tmpDir, '5ead41994208f468'))).toBe(false);
  });

  it('cleanup keeps the scratch dir of a still-running job', () => {
    const live = store.createTempDir('5ead41994208f468', 'job-live');
    const orphan = store.createTempDir('5ead41994208f468', 'job-orphan');
    fs.writeFileSync(path.join(live, 'audio.m4a'), 'in flight');
    fs.writeFileSync(path.join(orphan, 'audio.m4a'), 'abandoned');

    const result = store.cleanup({ keepTmpJobIds: new Set(['job-live']) });

    expect(result.deletedTmp).toBe(1);
    expect(fs.existsSync(path.join(live, 'audio.m4a'))).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
  });
});
