import type Database from 'better-sqlite3';

import { getDb } from './connection.js';

export type ChronicleVoiceSessionStatus = 'active' | 'drafting' | 'draft_ready' | 'committed' | 'discarded' | 'failed';

export interface ChronicleVoiceTranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'lookup';
  text: string;
  at: string;
  tool?: string;
  entityId?: number;
}

export interface ChronicleVoiceEntityCard {
  id: number;
  type: string;
  canonicalName: string;
  displayName?: string;
  aliases?: string[];
  summary?: string | null;
}

export interface ChronicleVoiceSession {
  id: string;
  title: string | null;
  status: ChronicleVoiceSessionStatus;
  mode: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  tool_call_count: number;
  transcript: ChronicleVoiceTranscriptEntry[];
  looked_up_cards: ChronicleVoiceEntityCard[];
  draft_date: string | null;
  draft_title: string | null;
  draft_text: string | null;
  committed_document_key: string | null;
  committed_at: string | null;
  error_message: string | null;
}

export interface ChronicleVoiceSessionSummary {
  id: string;
  title: string | null;
  status: ChronicleVoiceSessionStatus;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  tool_call_count: number;
  draft_date: string | null;
  draft_title: string | null;
  committed_document_key: string | null;
  committed_at: string | null;
}

interface RawRow {
  id: string;
  title: string | null;
  status: ChronicleVoiceSessionStatus;
  mode: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  tool_call_count: number;
  transcript_json: string;
  looked_up_cards_json: string;
  draft_date: string | null;
  draft_title: string | null;
  draft_text: string | null;
  committed_document_key: string | null;
  committed_at: string | null;
  error_message: string | null;
}

function resolve(db?: Database.Database): Database.Database {
  return db ?? getDb();
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function hydrate(row: RawRow): ChronicleVoiceSession {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    mode: row.mode ?? null,
    model: row.model ?? null,
    started_at: row.started_at,
    ended_at: row.ended_at,
    duration_sec: row.duration_sec,
    tool_call_count: row.tool_call_count,
    transcript: parseJsonArray<ChronicleVoiceTranscriptEntry>(row.transcript_json),
    looked_up_cards: parseJsonArray<ChronicleVoiceEntityCard>(row.looked_up_cards_json),
    draft_date: row.draft_date,
    draft_title: row.draft_title,
    draft_text: row.draft_text,
    committed_document_key: row.committed_document_key,
    committed_at: row.committed_at,
    error_message: row.error_message,
  };
}

export function createVoiceSession(
  db: Database.Database | undefined,
  input: { id: string; title: string | null; startedAt: string; mode: string; model: string },
): ChronicleVoiceSession {
  resolve(db)
    .prepare(
      `INSERT INTO chronicle_voice_sessions (id, title, status, started_at, mode, model)
       VALUES (?, ?, 'active', ?, ?, ?)`,
    )
    .run(input.id, input.title, input.startedAt, input.mode, input.model);
  return getVoiceSession(db, input.id)!;
}

export function getVoiceSession(db: Database.Database | undefined, id: string): ChronicleVoiceSession | undefined {
  const row = resolve(db).prepare('SELECT * FROM chronicle_voice_sessions WHERE id = ?').get(id) as RawRow | undefined;
  return row ? hydrate(row) : undefined;
}

export function listVoiceSessions(db?: Database.Database, limit = 50): ChronicleVoiceSessionSummary[] {
  return resolve(db)
    .prepare(
      `SELECT id, title, status, started_at, ended_at, duration_sec, tool_call_count,
              draft_date, draft_title, committed_document_key, committed_at
         FROM chronicle_voice_sessions
        ORDER BY started_at DESC
        LIMIT ?`,
    )
    .all(Math.max(1, Math.min(200, limit))) as ChronicleVoiceSessionSummary[];
}

export function recordVoiceToolLookup(
  db: Database.Database | undefined,
  input: {
    id: string;
    entry: ChronicleVoiceTranscriptEntry;
    entityCards: ChronicleVoiceEntityCard[];
  },
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  const existing = getVoiceSession(conn, input.id);
  if (!existing) return undefined;

  const nextTranscript = [...existing.transcript, input.entry];
  const cardById = new Map<number, ChronicleVoiceEntityCard>();
  for (const c of existing.looked_up_cards) cardById.set(c.id, c);
  for (const c of input.entityCards) cardById.set(c.id, c);
  const nextCards = Array.from(cardById.values());

  conn
    .prepare(
      `UPDATE chronicle_voice_sessions
          SET tool_call_count = tool_call_count + 1,
              transcript_json = ?,
              looked_up_cards_json = ?
        WHERE id = ?`,
    )
    .run(JSON.stringify(nextTranscript), JSON.stringify(nextCards), input.id);

  return getVoiceSession(conn, input.id);
}

export function appendVoiceTranscriptEntries(
  db: Database.Database | undefined,
  input: { id: string; entries: ChronicleVoiceTranscriptEntry[]; limit: number },
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  const existing = getVoiceSession(conn, input.id);
  if (!existing) return undefined;
  const known = new Set(existing.transcript.map((entry) => entry.id));
  const fresh = input.entries.filter((entry) => !known.has(entry.id));
  if (fresh.length === 0) return existing;
  const next = [...existing.transcript, ...fresh].slice(-input.limit);
  conn
    .prepare('UPDATE chronicle_voice_sessions SET transcript_json = ? WHERE id = ?')
    .run(JSON.stringify(next), input.id);
  return getVoiceSession(conn, input.id);
}

export function finishVoiceSession(
  db: Database.Database | undefined,
  input: {
    id: string;
    endedAt: string;
    durationSec: number;
    title: string | null;
    transcript: ChronicleVoiceTranscriptEntry[];
    status: 'draft_ready' | 'discarded' | 'failed';
    draftDate?: string | null;
    draftTitle?: string | null;
    draftText?: string | null;
    errorMessage?: string | null;
  },
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  conn
    .prepare(
      `UPDATE chronicle_voice_sessions
          SET ended_at = ?,
              duration_sec = ?,
              title = COALESCE(?, title),
              transcript_json = ?,
              status = ?,
              draft_date = ?,
              draft_title = ?,
              draft_text = ?,
              error_message = ?
        WHERE id = ?`,
    )
    .run(
      input.endedAt,
      Math.max(0, Math.round(input.durationSec)),
      input.title,
      JSON.stringify(input.transcript),
      input.status,
      input.draftDate ?? null,
      input.draftTitle ?? null,
      input.draftText ?? null,
      input.errorMessage ?? null,
      input.id,
    );
  return getVoiceSession(conn, input.id);
}

export function markVoiceDraftCommitted(
  db: Database.Database | undefined,
  input: {
    id: string;
    documentKey: string;
    committedAt: string;
    draftDate: string | null;
    draftTitle: string | null;
    draftText: string;
  },
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  conn
    .prepare(
      `UPDATE chronicle_voice_sessions
          SET status = 'committed',
              committed_document_key = ?,
              committed_at = ?,
              draft_date = ?,
              draft_title = ?,
              draft_text = ?,
              title = COALESCE(?, title)
        WHERE id = ?`,
    )
    .run(
      input.documentKey,
      input.committedAt,
      input.draftDate,
      input.draftTitle,
      input.draftText,
      input.draftTitle,
      input.id,
    );
  return getVoiceSession(conn, input.id);
}

export function setVoiceDraft(
  db: Database.Database | undefined,
  input: { id: string; draftDate: string; draftTitle: string; draftText: string },
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  conn
    .prepare(
      `UPDATE chronicle_voice_sessions
          SET status = 'draft_ready',
              draft_date = ?,
              draft_title = ?,
              draft_text = ?,
              error_message = NULL
        WHERE id = ?`,
    )
    .run(input.draftDate, input.draftTitle, input.draftText, input.id);
  return getVoiceSession(conn, input.id);
}

export function restoreVoiceCommittedDraft(
  db: Database.Database | undefined,
  input: { id: string; draftText: string | null; draftTitle: string | null },
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  conn
    .prepare(
      `UPDATE chronicle_voice_sessions
          SET status = 'committed',
              draft_text = COALESCE(?, draft_text),
              draft_title = COALESCE(?, draft_title)
        WHERE id = ?`,
    )
    .run(input.draftText, input.draftTitle, input.id);
  return getVoiceSession(conn, input.id);
}

export function markVoiceDraftDiscarded(
  db: Database.Database | undefined,
  id: string,
): ChronicleVoiceSession | undefined {
  const conn = resolve(db);
  conn
    .prepare(
      `UPDATE chronicle_voice_sessions
          SET status = 'discarded'
        WHERE id = ?`,
    )
    .run(id);
  return getVoiceSession(conn, id);
}
