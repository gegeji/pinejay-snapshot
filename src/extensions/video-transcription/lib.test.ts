import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VideoTranscriptionStore } from './store.js';
import { contentHashForAudio, transcribeLocalAudioFile, type LocalAudioTranscriptionEngine } from './lib.js';

let tmpDir: string;
let cacheDir: string;
let store: VideoTranscriptionStore;
const now = new Date('2026-07-02T00:00:00.000Z');

type Engine = LocalAudioTranscriptionEngine;
type FakeEngine = Engine & {
  unavailableReason: ReturnType<typeof vi.fn<Engine['unavailableReason']>>;
  transcribeAudioFile: ReturnType<typeof vi.fn<Engine['transcribeAudioFile']>>;
};

function makeEngine(overrides: Partial<FakeEngine> = {}): FakeEngine {
  return {
    name: 'gemini',
    model: () => 'gemini-test',
    unavailableReason: vi.fn<Engine['unavailableReason']>(() => null),
    transcribeAudioFile: vi.fn<Engine['transcribeAudioFile']>(async () => ({
      durationSec: 42,
      segments: [{ start: 0, end: 42, text: '  hello voice  ' }],
    })),
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-lib-tmp-'));
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-lib-cache-'));
  store = new VideoTranscriptionStore(cacheDir, { now: () => now });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

describe('transcribeLocalAudioFile', () => {
  const audioPath = () => {
    const p = path.join(tmpDir, 'audio.m4a');
    fs.writeFileSync(p, 'raw-audio-bytes');
    return p;
  };
  const contentHash = 'a'.repeat(64);

  it('transcribes a fresh clip, trims the text, and writes the content-hash cache', async () => {
    const engine = makeEngine();
    const result = await transcribeLocalAudioFile({
      audioPath: audioPath(),
      contentHash,
      tmpDir,
      store,
      engine,
      maxDurationSec: 180,
    });

    expect(result).toEqual({ status: 'ready', text: 'hello voice', durationSec: 42, cached: false });
    const cached = store.readLocalAudioCache(contentHash, 'gemini', 'gemini-test', 'auto');
    expect(cached).toEqual({ status: 'hit', text: 'hello voice\n', durationSec: 42 });
  });

  it('serves a cache hit without invoking the engine (same clip reposted)', async () => {
    const first = makeEngine();
    await transcribeLocalAudioFile({
      audioPath: audioPath(),
      contentHash,
      tmpDir,
      store,
      engine: first,
      maxDurationSec: 180,
    });

    const second = makeEngine();
    const result = await transcribeLocalAudioFile({
      audioPath: audioPath(),
      contentHash,
      tmpDir,
      store,
      engine: second,
      maxDurationSec: 180,
    });

    expect(result).toEqual({ status: 'ready', text: 'hello voice', durationSec: 42, cached: true });
    expect(second.unavailableReason).not.toHaveBeenCalled();
    expect(second.transcribeAudioFile).not.toHaveBeenCalled();
  });

  it('rejects when transcription is not configured (log-and-degrade upstream)', async () => {
    const engine = makeEngine({ unavailableReason: vi.fn<Engine['unavailableReason']>(() => 'no service account') });
    const result = await transcribeLocalAudioFile({
      audioPath: audioPath(),
      contentHash,
      tmpDir,
      store,
      engine,
      maxDurationSec: 180,
    });

    expect(result).toEqual({ status: 'rejected', reason: 'not_configured', message: 'no service account' });
    expect(engine.transcribeAudioFile).not.toHaveBeenCalled();
  });

  it('reports over-duration audio as duration_limit and caches nothing', async () => {
    const engine = makeEngine({
      transcribeAudioFile: vi.fn<Engine['transcribeAudioFile']>(async () => ({
        status: 'duration_limit' as const,
        durationSec: 300,
      })),
    });
    const result = await transcribeLocalAudioFile({
      audioPath: audioPath(),
      contentHash,
      tmpDir,
      store,
      engine,
      maxDurationSec: 180,
    });

    expect(result).toEqual({ status: 'rejected', reason: 'duration_limit', message: '300s exceeds 180s' });
    expect(engine.transcribeAudioFile.mock.calls[0][0]).toMatchObject({ maxDurationSec: 180 });
    expect(store.readLocalAudioCache(contentHash, 'gemini', 'gemini-test', 'auto')).toEqual({ status: 'miss' });
  });

  it('maps an engine failure to transcription_failed without throwing', async () => {
    const engine = makeEngine({
      transcribeAudioFile: vi.fn<Engine['transcribeAudioFile']>(async () => {
        throw new Error('Gemini request failed with HTTP 500');
      }),
    });
    const result = await transcribeLocalAudioFile({
      audioPath: audioPath(),
      contentHash,
      tmpDir,
      store,
      engine,
      maxDurationSec: 180,
    });

    expect(result).toEqual({
      status: 'rejected',
      reason: 'transcription_failed',
      message: 'Gemini request failed with HTTP 500',
    });
  });
});

describe('contentHashForAudio', () => {
  it('is a stable sha256 hex of the bytes (same clip → same key)', () => {
    const a = contentHashForAudio(Buffer.from('same bytes'));
    const b = contentHashForAudio(Buffer.from('same bytes'));
    const c = contentHashForAudio(Buffer.from('other bytes'));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
