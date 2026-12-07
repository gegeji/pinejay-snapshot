import fs from 'node:fs';
import path from 'node:path';

import { log } from '../../shared/log.js';
import { normalizeKey } from './sample.js';

const ENDPOINT = 'https://tatoeba.org/en/api_v0/search';
const MIN_LEN = 30;
const MAX_LEN = 120;

export type FetchImpl = (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

export const TATOEBA_EMPTY_RETRY_MS = 30 * 24 * 60 * 60 * 1000;

export interface TatoebaCacheEntry {
  sentence: string;
  checkedAt: string;
}

export type TatoebaCache = Record<string, TatoebaCacheEntry>;

export function readTatoebaCache(filePath: string, legacyPath?: string): TatoebaCache {
  const current = readJson(filePath);
  if (current !== undefined) {
    const out: TatoebaCache = {};
    for (const [k, v] of Object.entries(current)) {
      const e = v as Partial<TatoebaCacheEntry> | null;
      if (e && typeof e.sentence === 'string' && typeof e.checkedAt === 'string') {
        out[k] = { sentence: e.sentence, checkedAt: e.checkedAt };
      }
    }
    return out;
  }
  const legacy = legacyPath ? readJson(legacyPath) : undefined;
  const out: TatoebaCache = {};
  for (const [k, v] of Object.entries(legacy ?? {})) {
    if (typeof v === 'string' && v) out[k] = { sentence: v, checkedAt: '' };
  }
  return out;
}

function readJson(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    log.warn('word-daily: tatoeba cache is not an object, starting empty', { filePath });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('word-daily: tatoeba cache unreadable, starting empty', { filePath, err });
    }
  }
  return undefined;
}

export function writeTatoebaCache(filePath: string, cache: TatoebaCache): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(cache, null, 2));
  } catch (err) {
    log.warn('word-daily: failed to write tatoeba cache', { filePath, err });
  }
}

export function chooseSentence(term: string, sentences: string[]): string {
  const t = term.toLowerCase().trim();
  const containing = sentences.map((s) => s.trim()).filter((s) => s.length > 0 && s.toLowerCase().includes(t));
  if (containing.length === 0) return '';
  const banded = containing.filter((s) => s.length >= MIN_LEN && s.length <= MAX_LEN);
  const pool = banded.length > 0 ? banded : containing;
  return pool.reduce((best, s) => (s.length < best.length ? s : best));
}

function parseResults(json: unknown): string[] {
  const results = (json as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return [];
  return results
    .map((r) => (r && typeof r === 'object' ? (r as { text?: unknown }).text : undefined))
    .filter((t): t is string => typeof t === 'string');
}

export async function fetchTatoebaExample(
  term: string,
  cache: TatoebaCache,
  now: Date,
  fetchImpl: FetchImpl = defaultFetch,
): Promise<string> {
  const key = normalizeKey(term);
  if (!key) return '';
  const cached = Object.prototype.hasOwnProperty.call(cache, key) ? cache[key] : undefined;
  if (cached && (cached.sentence || now.getTime() - Date.parse(cached.checkedAt) < TATOEBA_EMPTY_RETRY_MS)) {
    return cached.sentence;
  }

  try {
    const url = `${ENDPOINT}?from=eng&query=${encodeURIComponent(term)}&sort=relevance`;
    const res = await fetchImpl(url);
    if (res.ok) {
      const sentence = chooseSentence(term, parseResults(await res.json()));
      cache[key] = { sentence, checkedAt: now.toISOString() };
      return sentence;
    }
  } catch (err) {
    log.warn('word-daily: tatoeba lookup failed', { term, err });
  }
  return '';
}

const defaultFetch: FetchImpl = (url) => fetch(url);
