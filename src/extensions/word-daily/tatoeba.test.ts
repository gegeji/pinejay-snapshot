import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  chooseSentence,
  fetchTatoebaExample,
  readTatoebaCache,
  TATOEBA_EMPTY_RETRY_MS,
  writeTatoebaCache,
  type FetchImpl,
  type TatoebaCache,
} from './tatoeba.js';

const NOW = new Date('2026-10-03T00:00:00Z');

function okResponse(results: Array<{ text: string }>) {
  return { ok: true, json: async () => ({ results }) };
}

describe('chooseSentence', () => {
  it('prefers the shortest sentence in the length band that contains the term', () => {
    const out = chooseSentence('ubiquitous', [
      'X.',
      'Cellphones are now ubiquitous in modern life today everywhere.',
      'Health problems related to ubiquitous environmental pollutants are increasingly common across the globe.',
    ]);
    expect(out).toBe('Cellphones are now ubiquitous in modern life today everywhere.');
  });

  it('falls back to the shortest containing sentence when none are in band', () => {
    const out = chooseSentence('resit', ['He took the resit.', 'He failed his resit again.']);
    expect(out).toBe('He took the resit.');
  });

  it('returns empty when no sentence contains the term', () => {
    expect(chooseSentence('zzz', ['nothing here', 'still nothing'])).toBe('');
  });
});

describe('fetchTatoebaExample', () => {
  it('fetches, chooses, and caches the result', async () => {
    const cache: TatoebaCache = {};
    const fetchImpl = vi
      .fn<FetchImpl>()
      .mockResolvedValue(okResponse([{ text: 'They live in a ubiquitous world of screens today.' }]));
    const out = await fetchTatoebaExample('ubiquitous', cache, NOW, fetchImpl);
    expect(out).toContain('ubiquitous');
    expect(cache['ubiquitous']).toEqual({ sentence: out, checkedAt: NOW.toISOString() });
    const out2 = await fetchTatoebaExample('Ubiquitous', cache, NOW, fetchImpl);
    expect(out2).toBe(out);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('negative-caches when the API responds with no usable hit', async () => {
    const cache: TatoebaCache = {};
    const fetchImpl = vi.fn<FetchImpl>().mockResolvedValue(okResponse([]));
    expect(await fetchTatoebaExample('obscureword', cache, NOW, fetchImpl)).toBe('');
    expect(cache['obscureword']).toEqual({ sentence: '', checkedAt: NOW.toISOString() });
    await fetchTatoebaExample('obscureword', cache, NOW, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('asks again once an empty answer is older than the retry window', async () => {
    const cache: TatoebaCache = { obscureword: { sentence: '', checkedAt: NOW.toISOString() } };
    const fetchImpl = vi
      .fn<FetchImpl>()
      .mockResolvedValue(okResponse([{ text: 'An obscureword appears in this sentence.' }]));
    const later = new Date(NOW.getTime() + TATOEBA_EMPTY_RETRY_MS);
    expect(await fetchTatoebaExample('obscureword', cache, later, fetchImpl)).toContain('obscureword');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does NOT cache on a network error (so a flaky network can retry later)', async () => {
    const cache: TatoebaCache = {};
    const fetchImpl = vi.fn<FetchImpl>().mockRejectedValue(new Error('network down'));
    expect(await fetchTatoebaExample('word', cache, NOW, fetchImpl)).toBe('');
    expect(Object.prototype.hasOwnProperty.call(cache, 'word')).toBe(false);
  });

  it('does NOT cache on a non-ok response', async () => {
    const cache: TatoebaCache = {};
    const fetchImpl = vi.fn<FetchImpl>().mockResolvedValue({ ok: false, json: async () => ({}) });
    expect(await fetchTatoebaExample('word', cache, NOW, fetchImpl)).toBe('');
    expect(Object.prototype.hasOwnProperty.call(cache, 'word')).toBe(false);
  });
});

describe('tatoeba cache file', () => {
  it('seeds from the legacy knowledge-base cache, dropping undated empty answers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tatoeba-cache-'));
    const legacy = path.join(dir, 'legacy.json');
    fs.writeFileSync(legacy, JSON.stringify({ found: 'A found sentence.', none: '' }));
    const current = path.join(dir, 'word-daily', 'tatoeba-cache.json');
    expect(readTatoebaCache(current, legacy)).toEqual({ found: { sentence: 'A found sentence.', checkedAt: '' } });

    writeTatoebaCache(current, { other: { sentence: '', checkedAt: NOW.toISOString() } });
    expect(readTatoebaCache(current, legacy)).toEqual({ other: { sentence: '', checkedAt: NOW.toISOString() } });
  });
});
