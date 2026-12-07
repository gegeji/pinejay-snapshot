#!/usr/bin/env tsx
import fs from 'fs';
import path from 'path';

import type Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { initDb, closeDb } from '../src/shared/db/connection.js';
import { getSession } from '../src/shared/db/sessions.js';
import {
  countDueMessages,
  getDeliveredIds,
  getDueOutboundMessages,
  getProcessingClaims,
  openInboundDbRaw,
  openOutboundDb,
} from '../src/shared/db/session-db.js';
import { heartbeatPath, inboundDbPath, outboundDbPath } from '../src/core/session/session-manager.js';
import { readHeartbeatSnapshot } from '../src/core/session/session-heartbeat.js';
import { summarizeSessionHealth } from '../src/core/session/session-health.js';

function usage(): never {
  console.error('Usage: pnpm tsx scripts/debug-session.ts <session-id>');
  process.exit(2);
}

function countPendingFuture(inDb: Database.Database): number {
  return (
    inDb
      .prepare(
        `SELECT COUNT(*) AS count FROM messages_in
         WHERE status = 'pending'
           AND trigger = 1
           AND process_after IS NOT NULL
           AND datetime(process_after) > datetime('now')`,
      )
      .get() as { count: number }
  ).count;
}

function countDeliveryStatus(inDb: Database.Database, status: string): number {
  return (
    inDb.prepare('SELECT COUNT(*) AS count FROM delivered WHERE status = ?').get(status) as {
      count: number;
    }
  ).count;
}

function readContainerIncarnation(outDb: Database.Database | null): string | null {
  if (!outDb) return null;
  try {
    const cols = new Set(
      (outDb.prepare("PRAGMA table_info('container_state')").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!cols.has('incarnation_id')) return null;
    const row = outDb.prepare('SELECT incarnation_id FROM container_state WHERE id = 1').get() as
      { incarnation_id: string | null } | undefined;
    return row?.incarnation_id ?? null;
  } catch {
    return null;
  }
}

function countUndelivered(inDb: Database.Database, outDb: Database.Database | null): number {
  if (!outDb) return 0;
  const delivered = getDeliveredIds(inDb);
  return getDueOutboundMessages(outDb).filter((msg) => !delivered.has(msg.id)).length;
}

function readLastMessages(inDb: Database.Database): Array<{
  id: string;
  seq: number | null;
  status: string;
  replyStatus?: string;
  attachmentStatuses?: string[];
}> {
  const rows = inDb
    .prepare('SELECT id, seq, status, content FROM messages_in ORDER BY seq DESC LIMIT 5')
    .all() as Array<{ id: string; seq: number | null; status: string; content: string }>;

  return rows.map((row) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content);
    } catch {
      parsed = null;
    }
    const content = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const reply = content.reply as { status?: unknown } | undefined;
    const attachments = Array.isArray(content.attachments) ? content.attachments : [];
    return {
      id: row.id,
      seq: row.seq,
      status: row.status,
      replyStatus: typeof reply?.status === 'string' ? reply.status : undefined,
      attachmentStatuses: attachments
        .map((item) => {
          if (typeof item !== 'object' || item === null) return null;
          const attachment = item as { type?: unknown; status?: unknown };
          const type = typeof attachment.type === 'string' ? attachment.type : 'file';
          const status = typeof attachment.status === 'string' ? attachment.status : 'unknown';
          return `${type}:${status}`;
        })
        .filter((item): item is string => item !== null),
    };
  });
}

const sessionId = process.argv[2];
if (!sessionId) usage();

initDb(path.join(DATA_DIR, 'v2.db'));

try {
  const session = getSession(sessionId);
  if (!session) {
    console.error(`Session not found: ${sessionId}`);
    process.exit(1);
  }

  const inPath = inboundDbPath(session.agent_group_id, session.id);
  const outPath = outboundDbPath(session.agent_group_id, session.id);
  if (!fs.existsSync(inPath)) {
    console.error(`Inbound DB not found: ${inPath}`);
    process.exit(1);
  }

  const inDb = openInboundDbRaw(inPath);
  const outDb = fs.existsSync(outPath) ? openOutboundDb(outPath) : null;

  try {
    const incarnationId = readContainerIncarnation(outDb);
    const heartbeat = readHeartbeatSnapshot(heartbeatPath(session.agent_group_id, session.id), incarnationId);

    console.log(
      summarizeSessionHealth({
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        logicalChannelId: session.logical_channel_id ?? null,
        container: {
          status: session.container_status,
          incarnationId,
          heartbeat,
        },
        inbound: {
          pendingDue: countDueMessages(inDb),
          pendingFuture: countPendingFuture(inDb),
          processing: outDb ? getProcessingClaims(outDb).length : 0,
        },
        outbound: {
          undelivered: countUndelivered(inDb, outDb),
          retryingDelivery: countDeliveryStatus(inDb, 'retrying'),
          cancelledDelivery: countDeliveryStatus(inDb, 'cancelled'),
          failedDelivery: countDeliveryStatus(inDb, 'failed'),
        },
        lastMessages: readLastMessages(inDb),
      }),
    );
  } finally {
    inDb.close();
    outDb?.close();
  }
} finally {
  closeDb();
}
