import { message, type MessageRef } from '../../shared/i18n/messages.js';
import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

import { getViewpointsPath } from '../../shared/config.js';
import { isLegitimateFileMissing } from '../../shared/util/legitimate-missing.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface ViewpointEntry {
  id: string;
  createdAt: string;
  question: string;
  viewpoint: string;
  language: string;
  topic: string;
  source: {
    titleMessage?: MessageRef;
    title: string;
    author: string;
    publication: string;
    url: string;
    location: string;
    date: string;
  };
  quote: string;
  tags: string[];
}

export interface ViewpointTopic {
  slug: string;
  topic: string;
  count: number;
}

export interface ReadError {
  source: string;
  message: string;
  failure?: ProductFailure;
}

export interface ViewpointsResponse {
  generatedAt: string;
  entries: ViewpointEntry[];
  total: number;
  topics: ViewpointTopic[];
  readErrors: ReadError[];
  nextOffset: number | null;
}

export interface QueryViewpointsOpts {
  offset?: number;
  limit?: number;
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

function normalizeEntry(raw: Record<string, unknown>): ViewpointEntry {
  const source = (raw.source && typeof raw.source === 'object' ? raw.source : {}) as Record<string, unknown>;
  return {
    id: str(raw.id),
    createdAt: str(raw.created_at),
    question: str(raw.question),
    viewpoint: str(raw.viewpoint),
    language: str(raw.language) || 'unknown',
    topic: str(raw.topic) || 'uncategorized',
    source: {
      title: str(source.title) || 'unknown source',
      ...(!str(source.title) ? { titleMessage: message('wordPhrases.noSource', {}) } : {}),
      author: str(source.author),
      publication: str(source.publication),
      url: str(source.url),
      location: str(source.location),
      date: str(source.date),
    },
    quote: str(raw.quote),
    tags: Array.isArray(raw.tags) ? raw.tags.map(str).filter(Boolean) : [],
  };
}

function readViewpointDatabase(
  root: string,
  readErrors: ReadError[],
  page: { offset: number; limit: number },
): { entries: ViewpointEntry[]; total: number; topics: ViewpointTopic[] } | null {
  const dbPath = path.join(root, 'viewpoints.db');
  if (!fs.existsSync(dbPath)) return null;
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const total = (db.prepare('SELECT COUNT(*) AS n FROM viewpoints').get() as { n: number }).n;
      const topics = db
        .prepare(
          "SELECT COALESCE(NULLIF(TRIM(topic), ''), 'uncategorized') AS topic, COUNT(*) AS count FROM viewpoints GROUP BY COALESCE(NULLIF(TRIM(topic), ''), 'uncategorized') ORDER BY count DESC, topic ASC",
        )
        .all() as Array<{ topic: string; count: number }>;
      const rows = db
        .prepare(
          `SELECT id, created_at, question, viewpoint, language, topic,
        source_title, source_author, source_publication, source_url, source_location, source_date,
        quote, tags_json FROM viewpoints ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?`,
        )
        .all(page.limit, page.offset) as Array<Record<string, unknown>>;
      const entries = rows.map((row) => ({
        id: str(row.id),
        createdAt: str(row.created_at),
        question: str(row.question),
        viewpoint: str(row.viewpoint),
        language: str(row.language) || 'unknown',
        topic: str(row.topic).trim() || 'uncategorized',
        source: {
          title: str(row.source_title) || 'unknown source',
          ...(!str(row.source_title) ? { titleMessage: message('wordPhrases.noSource', {}) } : {}),
          author: str(row.source_author),
          publication: str(row.source_publication),
          url: str(row.source_url),
          location: str(row.source_location),
          date: str(row.source_date),
        },
        quote: str(row.quote),
        tags: (() => {
          try {
            const value = JSON.parse(str(row.tags_json));
            return Array.isArray(value) ? value.map(str).filter(Boolean) : [];
          } catch {
            return [];
          }
        })(),
      }));
      return { entries, total, topics: topics.map((t) => ({ slug: t.topic, topic: t.topic, count: t.count })) };
    } finally {
      db.close();
    }
  } catch (err) {
    readErrors.push({
      source: 'viewpoints-database',
      message: err instanceof Error ? err.message : String(err),
      failure: productFailure('tools_source_read_failed', { source: 'viewpoints-database' }),
    });
    return null;
  }
}

export function queryViewpoints(opts: QueryViewpointsOpts = {}): ViewpointsResponse {
  const readErrors: ReadError[] = [];
  const root = getViewpointsPath();

  const empty: ViewpointsResponse = {
    generatedAt: new Date().toISOString(),
    entries: [],
    total: 0,
    topics: [],
    readErrors,
    nextOffset: null,
  };
  if (!root) return empty;

  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.max(1, Math.min(MAX_LIMIT, opts.limit ?? DEFAULT_LIMIT));

  const databasePage = readViewpointDatabase(root, readErrors, { offset, limit });
  if (!databasePage && fs.existsSync(path.join(root, 'viewpoints.db'))) return empty;
  let entries: ViewpointEntry[];
  let available: number;
  if (databasePage) {
    entries = databasePage.entries;
    available = databasePage.total;
  } else {
    const archivePath = path.join(root, 'entries.jsonl');
    let archiveRaw: unknown[] | null = null;
    try {
      archiveRaw = fs
        .readFileSync(archivePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .reverse();
    } catch (err) {
      if (!isLegitimateFileMissing(err))
        readErrors.push({
          source: 'viewpoints-archive',
          message: err instanceof Error ? err.message : String(err),
          failure: productFailure('tools_source_read_failed', { source: 'viewpoints-archive' }),
        });
    }
    const recentRaw = archiveRaw ?? readJsonFile(path.join(root, 'recent.json'), 'viewpoints-recent', readErrors);
    const allEntries: ViewpointEntry[] = Array.isArray(recentRaw)
      ? recentRaw
          .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
          .map(normalizeEntry)
          .filter((e) => e.viewpoint)
      : [];
    entries = allEntries.slice(offset, offset + limit);
    available = allEntries.length;
  }

  const indexRaw = readJsonFile(path.join(root, 'index.json'), 'viewpoints-index', readErrors) as {
    total_entries?: number;
    topics?: Array<{ slug?: string; topic?: string; count?: number }>;
  } | null;
  const total = databasePage
    ? databasePage.total
    : typeof indexRaw?.total_entries === 'number'
      ? indexRaw.total_entries
      : available;
  const indexedTopics: ViewpointTopic[] = Array.isArray(indexRaw?.topics)
    ? indexRaw!.topics.slice(0, 12).map((t) => ({
        slug: str(t.slug),
        topic: str(t.topic) || str(t.slug),
        count: typeof t.count === 'number' ? t.count : 0,
      }))
    : [];
  const topics = databasePage
    ? databasePage.topics.map((t) => ({
        ...t,
        topic: indexedTopics.find((indexed) => indexed.slug === t.slug || indexed.topic === t.topic)?.topic ?? t.topic,
      }))
    : indexedTopics;

  return {
    generatedAt: new Date().toISOString(),
    entries,
    total,
    topics,
    readErrors,
    nextOffset: offset + entries.length < available ? offset + entries.length : null,
  };
}
