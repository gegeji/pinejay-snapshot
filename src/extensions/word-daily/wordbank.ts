import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { message, type MessageRef } from '../../shared/i18n/messages.js';
import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';

import fs from 'fs';
import path from 'path';

import { knownErrorBody, sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { isLegitimateFileMissing } from '../../shared/util/legitimate-missing.js';
import { wordFormKey, type EudicWord } from '../eudic/types.js';
import { readEudicSnapshot } from '../eudic/store.js';

const PAGE_SIZE = 60;
const MAX_PAGE_SIZE = 200;

export interface WordbankPhrase {
  id: string;
  createdAt: string;
  expression: string;
  requestedExpression: string;
  language: string;
  topic: string;
  source: { titleMessage?: MessageRef; title: string; location: string; url: string; date: string };
  quote: string;
  meaning: string;
  explanation: string;
  simpleRewrite: string;
  tags: string[];
}

export interface WordbankEudicWord extends EudicWord {
  organized: boolean | null;
}

export interface WordbankTopic {
  slug: string;
  topic: string;
  count: number;
}

export interface ReadError {
  source: string;
  message: string;
  failure?: ProductFailure;
}

export interface WordbankResponse {
  generatedAt: string;
  phrases: {
    entries: WordbankPhrase[];
    total: number;
    topics: WordbankTopic[];
    nextOffset: number | null;
  };
  eudic: {
    available: boolean;
    source: 'database' | 'none';
    sourceLabel: string;
    sourceLabelMessage?: MessageRef;
    snapshotId: string;
    importedAt: string;
    total: number;
    words: WordbankEudicWord[];
    message?: string;
    mode: 'newest' | 'shuffle';
    batch?: { index: number; count: number };
    nextOffset: number | null;
  };
  readErrors: ReadError[];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function readJsonFile(filePath: string, source: string, readErrors: ReadError[]): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (!isLegitimateFileMissing(err)) {
      readErrors.push({
        source,
        message: err instanceof Error ? err.message : String(err),
        failure: productFailure('tools_source_read_failed', { source }),
      });
    }
    return null;
  }
}

function normalizePhrase(raw: Record<string, unknown>): WordbankPhrase {
  const source = (raw.source && typeof raw.source === 'object' ? raw.source : {}) as Record<string, unknown>;
  return {
    id: str(raw.id),
    createdAt: str(raw.created_at),
    expression: str(raw.expression),
    requestedExpression: str(raw.requested_expression),
    language: str(raw.language) || 'unknown',
    topic: str(raw.topic) || 'uncategorized',
    source: {
      title: str(source.title) || 'unknown source',
      ...(!str(source.title) ? { titleMessage: message('wordPhrases.noSource', {}) } : {}),
      location: str(source.location),
      url: str(source.url),
      date: str(source.date),
    },
    quote: str(raw.quote),
    meaning: str(raw.meaning),
    explanation: str(raw.explanation),
    simpleRewrite: str(raw.simple_rewrite),
    tags: Array.isArray(raw.tags) ? raw.tags.map(str).filter(Boolean) : [],
  };
}

export function readAllWordbankPhrases(root: string, readErrors: ReadError[] = []): WordbankPhrase[] {
  if (!root) return [];

  let archiveRaw: unknown[] | null = null;
  try {
    archiveRaw = fs
      .readFileSync(path.join(root, 'entries.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .reverse();
  } catch (err) {
    if (!isLegitimateFileMissing(err))
      readErrors.push({
        source: 'wordbank-archive',
        message: err instanceof Error ? err.message : String(err),
        failure: productFailure('tools_source_read_failed', { source: 'wordbank-archive' }),
      });
  }
  const recentRaw = archiveRaw ?? readJsonFile(path.join(root, 'recent.json'), 'wordbank-recent', readErrors);
  return Array.isArray(recentRaw)
    ? recentRaw
        .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
        .map(normalizePhrase)
        .filter((e) => e.expression)
    : [];
}

function readPhrases(
  root: string,
  allEntries: WordbankPhrase[],
  readErrors: ReadError[],
  opts: QueryWordbankOpts,
): WordbankResponse['phrases'] {
  if (!root) return { entries: [], total: 0, topics: [], nextOffset: null };

  const offset = Math.max(0, opts.phraseOffset ?? 0);
  const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, opts.limit ?? PAGE_SIZE));
  const entries = allEntries.slice(offset, offset + limit);

  const indexRaw = readJsonFile(path.join(root, 'index.json'), 'wordbank-index', readErrors) as {
    total_entries?: number;
    topics?: Array<{ slug?: string; topic?: string; count?: number }>;
  } | null;
  const total = typeof indexRaw?.total_entries === 'number' ? indexRaw.total_entries : allEntries.length;
  const topics: WordbankTopic[] = Array.isArray(indexRaw?.topics)
    ? indexRaw!.topics.slice(0, 12).map((t) => ({
        slug: str(t.slug),
        topic: str(t.topic) || str(t.slug),
        count: typeof t.count === 'number' ? t.count : 0,
      }))
    : [];

  return {
    entries,
    total,
    topics,
    nextOffset: offset + entries.length < allEntries.length ? offset + entries.length : null,
  };
}

async function readEudicSection(
  opts: QueryWordbankOpts,
  phrases: WordbankPhrase[],
  phrasesReadable: boolean,
): Promise<WordbankResponse['eudic']> {
  const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, opts.limit ?? (opts.shuffle ? 24 : PAGE_SIZE)));
  const snapshot = readEudicSnapshot(limit, {
    shuffle: opts.shuffle,
    batch: opts.batch,
    offset: opts.eudicOffset,
  });
  if (snapshot.available) {
    const grouped = phrasesReadable ? new Set<string>() : null;
    for (const phrase of phrases) {
      grouped?.add(wordFormKey(phrase.expression));
      if (phrase.requestedExpression) grouped?.add(wordFormKey(phrase.requestedExpression));
    }
    return {
      available: true,
      source: 'database',
      sourceLabel: '欧路词库',
      sourceLabelMessage: message('tools.eudicSource', {}),
      snapshotId: snapshot.fingerprint.slice(0, 16),
      importedAt: snapshot.importedAt,
      total: snapshot.total,
      words: snapshot.words.map((w) => ({ ...w, organized: grouped ? grouped.has(wordFormKey(w.word)) : null })),
      mode: snapshot.mode,
      ...(snapshot.batch ? { batch: snapshot.batch } : {}),
      nextOffset:
        snapshot.mode === 'newest' && (opts.eudicOffset ?? 0) + snapshot.words.length < snapshot.total
          ? (opts.eudicOffset ?? 0) + snapshot.words.length
          : null,
    };
  }
  return {
    available: false,
    source: 'none',
    sourceLabel: '',
    snapshotId: '',
    importedAt: '',
    total: 0,
    words: [],
    message: '尚未导入欧路学习记录',
    mode: 'newest',
    nextOffset: null,
  };
}

export interface QueryWordbankOpts {
  force?: boolean;
  shuffle?: boolean;
  batch?: number;
  phraseOffset?: number;
  eudicOffset?: number;
  limit?: number;
}

export async function queryWordbank(root: string, opts: QueryWordbankOpts = {}): Promise<WordbankResponse> {
  const readErrors: ReadError[] = [];
  const allPhrases = readAllWordbankPhrases(root, readErrors);
  const phrasesReadable =
    root !== '' &&
    readErrors.length === 0 &&
    ['entries.jsonl', 'recent.json'].some((name) => fs.existsSync(path.join(root, name)));
  const phrases = readPhrases(root, allPhrases, readErrors, opts);
  const eudic = await readEudicSection(opts, allPhrases, phrasesReadable);

  return { generatedAt: new Date().toISOString(), phrases, eudic, readErrors };
}

const WORDBANK_PATH = '/api/runtime-board/wordbank';

export function createWordbankBoardRoute(wordbankRoot: () => string): BoardRoute {
  return {
    name: 'wordbank',
    pathPrefix: WORDBANK_PATH,
    endpoints: [
      {
        method: 'GET',
        path: '/api/runtime-board/wordbank',
        access: 'read',
        purpose: 'AI phrases from the wordbank and the Eudic snapshot.',
        request: 'batch, phraseOffset, eudicOffset, limit, refresh=1, shuffle=1',
        response: 'WordbankResponse (extensions/word-daily/wordbank.ts)',
      },
    ],
    matches: (method, pathname) => method === 'GET' && pathname === WORDBANK_PATH,
    async handle(_method, pathname, req, res) {
      try {
        const sp = new URL(req.url ?? pathname, 'http://board').searchParams;
        const batchRaw = Number.parseInt(sp.get('batch') ?? '', 10);
        const phraseOffset = Number.parseInt(sp.get('phraseOffset') ?? '', 10);
        const eudicOffset = Number.parseInt(sp.get('eudicOffset') ?? '', 10);
        const limit = Number.parseInt(sp.get('limit') ?? '', 10);
        sendBoardJson(
          res,
          200,
          await queryWordbank(wordbankRoot(), {
            force: sp.get('refresh') === '1',
            shuffle: sp.get('shuffle') === '1',
            batch: Number.isFinite(batchRaw) ? batchRaw : 0,
            phraseOffset: Number.isFinite(phraseOffset) ? phraseOffset : 0,
            eudicOffset: Number.isFinite(eudicOffset) ? eudicOffset : 0,
            limit: Number.isFinite(limit) ? limit : undefined,
          }),
        );
      } catch (err) {
        sendBoardJson(
          res,
          500,
          knownErrorBody(err instanceof Error ? err.message : String(err), 'tools_wordbank_read_failed'),
        );
      }
      return true;
    },
  };
}
