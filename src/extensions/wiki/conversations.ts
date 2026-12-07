import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

import { sessionDir } from '../../core/session/session-manager.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getAllSessions, getSession } from '../../shared/db/sessions.js';

export type TurnDirection = 'in' | 'out';

export interface ConversationTurn {
  readonly dir: TurnDirection;
  readonly seq: number;
  readonly messageId: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly timestamp: string;
  readonly epoch: number;
  readonly senderUserId: string | null;
}

export interface ConversationRef {
  readonly dir: TurnDirection;
  readonly seq: number;
}

const MAX_SEARCH_SESSIONS = 400;

function parse(content: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(content) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function inboundText(obj: Record<string, unknown>): string | null {
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  return text || null;
}

function inboundSender(obj: Record<string, unknown>): string | null {
  const sender = obj.sender as { user_id?: unknown; is_bot?: unknown } | undefined;
  if (sender && typeof sender.user_id === 'string' && sender.is_bot !== true) return sender.user_id;
  const author = obj.author as { userId?: unknown; isBot?: unknown } | undefined;
  if (author && typeof author.userId === 'string' && author.isBot !== true) return author.userId;
  return null;
}

function outboundText(obj: Record<string, unknown>): string | null {
  if (obj.operation || obj.action || obj.agent_error) return null;
  if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim();
  if (obj.card && typeof obj.fallbackText === 'string' && obj.fallbackText.trim()) return obj.fallbackText.trim();
  return null;
}

function openReadOnly(file: string): Database.Database | null {
  if (!fs.existsSync(file)) return null;
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
}

export interface SessionLocation {
  readonly agentGroupId: string;
  readonly sessionId: string;
}

export function sessionStillStored(location: SessionLocation): boolean {
  return fs.existsSync(path.join(sessionDir(location.agentGroupId, location.sessionId), 'inbound.db'));
}

export type ConversationScope = (agentGroupId: string) => boolean;

export const CROSS_TOPIC_READER_GROUP_ID = 'soul_agent';

export function conversationScopeFor(callerAgentGroupId: string): ConversationScope {
  if (callerAgentGroupId === CROSS_TOPIC_READER_GROUP_ID) return () => true;
  return (agentGroupId) => agentGroupId === callerAgentGroupId;
}

export function locateSession(sessionId: string, scope: ConversationScope): SessionLocation | null {
  const session = getSession(sessionId);
  if (!session || !scope(session.agent_group_id)) return null;
  return { agentGroupId: session.agent_group_id, sessionId: session.id };
}

export function topicName(agentGroupId: string): string {
  return getAgentGroup(agentGroupId)?.name ?? agentGroupId;
}

export function readConversation(location: SessionLocation): ConversationTurn[] | null {
  const dir = sessionDir(location.agentGroupId, location.sessionId);
  const inDb = openReadOnly(path.join(dir, 'inbound.db'));
  if (!inDb) return null;
  const outDb = openReadOnly(path.join(dir, 'outbound.db'));
  try {
    const raw: { dir: TurnDirection; seq: number; id: string; timestamp: string; content: string }[] = [];
    for (const row of inDb
      .prepare(`SELECT id, seq, timestamp, content FROM messages_in WHERE kind IN ('chat', 'chat-sdk') ORDER BY seq`)
      .all() as { id: string; seq: number; timestamp: string; content: string }[]) {
      raw.push({ dir: 'in', ...row });
    }
    if (outDb) {
      for (const row of outDb
        .prepare(`SELECT id, seq, timestamp, content FROM messages_out WHERE kind = 'chat' ORDER BY seq`)
        .all() as { id: string; seq: number; timestamp: string; content: string }[]) {
        raw.push({ dir: 'out', ...row });
      }
    }
    const time = (value: string) => {
      const ms = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
      return Number.isFinite(ms) ? ms : 0;
    };
    raw.sort((a, b) => time(a.timestamp) - time(b.timestamp) || (a.dir === b.dir ? a.seq - b.seq : 0));
    const turns: ConversationTurn[] = [];
    let epoch = 0;
    for (const row of raw) {
      const obj = parse(row.content);
      if (!obj) continue;
      if (row.dir === 'out' && obj.sessionReset === true) {
        epoch += 1;
        continue;
      }
      const text = row.dir === 'in' ? inboundText(obj) : outboundText(obj);
      if (!text) continue;
      turns.push({
        dir: row.dir,
        seq: row.seq,
        messageId: row.id,
        role: row.dir === 'in' ? 'user' : 'assistant',
        text,
        timestamp: new Date(time(row.timestamp)).toISOString(),
        epoch,
        senderUserId: row.dir === 'in' ? inboundSender(obj) : null,
      });
    }
    return turns;
  } finally {
    inDb.close();
    outDb?.close();
  }
}

export function readInboundChat(
  location: SessionLocation,
  messageRef: string,
): { id: string; seq: number; timestamp: string; senderUserId: string | null; text: string | null } | null {
  const inDb = openReadOnly(path.join(sessionDir(location.agentGroupId, location.sessionId), 'inbound.db'));
  if (!inDb) return null;
  try {
    const bySeq = /^\d+$/.test(messageRef);
    const row = inDb
      .prepare(
        `SELECT id, seq, timestamp, content FROM messages_in WHERE ${bySeq ? 'seq' : 'id'} = ? AND kind IN ('chat', 'chat-sdk')`,
      )
      .get(bySeq ? Number(messageRef) : messageRef) as
      { id: string; seq: number; timestamp: string; content: string } | undefined;
    if (!row) return null;
    const obj = parse(row.content);
    if (!obj) return null;
    return {
      id: row.id,
      seq: row.seq,
      timestamp: row.timestamp,
      senderUserId: inboundSender(obj),
      text: inboundText(obj),
    };
  } finally {
    inDb.close();
  }
}

function rawContentMayMatch(location: SessionLocation, query: string): boolean {
  if (/["\\\n]/.test(query)) return true;
  const dir = sessionDir(location.agentGroupId, location.sessionId);
  const pattern = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  for (const [file, table] of [
    ['inbound.db', 'messages_in'],
    ['outbound.db', 'messages_out'],
  ] as const) {
    const db = openReadOnly(path.join(dir, file));
    if (!db) continue;
    try {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE content LIKE ? ESCAPE '\\' LIMIT 1`).get(pattern)) return true;
    } catch {
      return true;
    } finally {
      db.close();
    }
  }
  return false;
}

export interface ConversationSearchHit extends SessionLocation {
  readonly topic: string;
  readonly turn: ConversationTurn;
}

export function searchConversations(query: string, scope: ConversationScope, limit = 20): ConversationSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const sessions = getAllSessions()
    .filter((session) => session.messaging_group_id && scope(session.agent_group_id))
    .sort((a, b) => (b.last_active ?? b.created_at).localeCompare(a.last_active ?? a.created_at))
    .slice(0, MAX_SEARCH_SESSIONS);
  const hits: ConversationSearchHit[] = [];
  for (const session of sessions) {
    const location = { agentGroupId: session.agent_group_id, sessionId: session.id };
    if (!rawContentMayMatch(location, query.trim())) continue;
    const turns = readConversation(location);
    if (!turns) continue;
    const topic = topicName(session.agent_group_id);
    for (const turn of turns) {
      if (turn.text.toLowerCase().includes(q)) hits.push({ ...location, topic, turn });
    }
  }
  hits.sort((a, b) => b.turn.timestamp.localeCompare(a.turn.timestamp));
  return hits.slice(0, Math.min(Math.max(limit, 1), 50));
}
