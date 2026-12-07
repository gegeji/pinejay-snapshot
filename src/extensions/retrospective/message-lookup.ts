import fs from 'node:fs';

import Database from 'better-sqlite3';

import { inboundDbPath, outboundDbPath } from '../../core/session/session-manager.js';
import type { MessageLookup, QuotedMessage } from './admission.js';

const HUMAN_ROW_FILTER = `kind IN ('chat','chat-sdk') AND (channel_type IS NULL OR channel_type <> 'agent')`;

export function rowText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed?.text === 'string' ? parsed.text : content;
  } catch {
    return content;
  }
}

function readRow(db: Database.Database | null, table: 'messages_in' | 'messages_out', seq: number) {
  if (!db) return undefined;
  return db.prepare(`SELECT content FROM ${table} WHERE seq = ? AND ${HUMAN_ROW_FILTER}`).get(seq) as
    { content: string } | undefined;
}

export function lookupInSessionDbs(
  sessionId: string,
  inDb: Database.Database | null,
  outDb: Database.Database | null,
): MessageLookup {
  return (citedSessionId: string, seq: number): QuotedMessage | null => {
    if (citedSessionId !== sessionId || !Number.isInteger(seq)) return null;
    const inbound = readRow(inDb, 'messages_in', seq);
    if (inbound) return { text: rowText(inbound.content), fromUser: true };
    const outbound = readRow(outDb, 'messages_out', seq);
    if (outbound) return { text: rowText(outbound.content), fromUser: false };
    return null;
  };
}

function openReadOnly(dbPath: string): Database.Database | null {
  if (!fs.existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  db.pragma('busy_timeout = 5000');
  return db;
}

export function withSessionMessageLookup<T>(
  agentGroupId: string,
  sessionId: string,
  fn: (lookup: MessageLookup) => T,
): T {
  const inDb = openReadOnly(inboundDbPath(agentGroupId, sessionId));
  let outDb: Database.Database | null = null;
  try {
    outDb = openReadOnly(outboundDbPath(agentGroupId, sessionId));
    return fn(lookupInSessionDbs(sessionId, inDb, outDb));
  } finally {
    outDb?.close();
    inDb?.close();
  }
}
