import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { isSafeAttachmentName } from '../inbound/attachment-safety.js';
import type { OutboundFile } from '../../shared/channels/adapter.js';
import { DATA_DIR } from '../../shared/config.js';
import { getDb } from '../../shared/db/connection.js';
import { ensureContainedInboxDir, isPathInside } from '../inbound/inbox-safety.js';
import { removeKeptImages, retainDeliveredImages } from './sent-images.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import {
  createSession,
  findBackendSession,
  findSessionByAgentGroup,
  findSessionForLogicalChannel,
  findSessionForAgent,
  getSession,
  updateSession,
  updateSessionOrigin,
} from '../../shared/db/sessions.js';
import {
  ensureSchema,
  openInboundDbRaw,
  openOutboundDb as openOutboundDbRaw,
  openOutboundDbRw as openOutboundDbRwRaw,
  upsertSessionRouting,
  insertMessage,
  migrateHostSentMessagesTable,
  migrateMessagesInTable,
  migrateRecoveryConstraints,
  migrateSuggestedJobsTable,
  replaceDestinations,
  type DestinationRow,
  type OutboundMessage,
} from '../../shared/db/session-db.js';
import { log } from '../../shared/log.js';
import type { Session } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { applyInflowGuards, ATTACHMENT_SIZE_LIMIT_BYTES } from '../inbound/inflow-guard.js';
import {
  ensureExtension,
  extensionForMime,
  hasExtension,
  mimeForFilename,
  sniffExtension,
} from '../../shared/util/mime-extension.js';

export function sessionsBaseDir(): string {
  return path.join(DATA_DIR, 'v2-sessions');
}

export function sessionDir(agentGroupId: string, sessionId: string): string {
  return path.join(sessionsBaseDir(), agentGroupId, sessionId);
}

export function sentImagesDir(agentGroupId: string, sessionId: string): string {
  return path.join(sessionsBaseDir(), agentGroupId, '.sent-images', sessionId);
}

export function removeSentImages(agentGroupId: string, sessionId: string): boolean {
  return removeKeptImages(path.join(sessionsBaseDir(), agentGroupId, '.sent-images'), sessionId);
}

export function inboundDbPath(agentGroupId: string, sessionId: string): string {
  return path.join(sessionDir(agentGroupId, sessionId), 'inbound.db');
}

export function outboundDbPath(agentGroupId: string, sessionId: string): string {
  return path.join(sessionDir(agentGroupId, sessionId), 'outbound.db');
}

export function runtimeEventsPendingDir(agentGroupId: string, sessionId: string): string {
  return path.join(sessionDir(agentGroupId, sessionId), 'runtime-events-pending');
}

export function hostOutboundPendingDir(agentGroupId: string, sessionId: string): string {
  return path.join(sessionDir(agentGroupId, sessionId), 'host-outbound-pending');
}

export function heartbeatPath(agentGroupId: string, sessionId: string): string {
  return path.join(sessionDir(agentGroupId, sessionId), '.heartbeat');
}

function generateId(): string {
  return newId('sess');
}

function isUniqueConstraintConflict(err: unknown): err is Error {
  return err instanceof Error && err.message.includes('UNIQUE constraint failed');
}

export function resolveSession(
  agentGroupId: string,
  messagingGroupId: string | null,
  threadId: string | null,
  sessionMode: 'shared' | 'per-thread' | 'agent-shared',
): { session: Session; created: boolean } {
  const fastExisting = findExistingForMode(agentGroupId, messagingGroupId, threadId, sessionMode);
  if (fastExisting) return { session: fastExisting, created: false };

  const lookupThreadId = sessionMode === 'per-thread' ? threadId : null;
  try {
    return getDb().transaction(() => {
      const racedExisting = findExistingForMode(agentGroupId, messagingGroupId, threadId, sessionMode);
      if (racedExisting) return { session: racedExisting, created: false };

      const id = generateId();
      const session: Session = {
        id,
        agent_group_id: agentGroupId,
        messaging_group_id: messagingGroupId,
        thread_id: lookupThreadId,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: new Date().toISOString(),
      };

      createSession(session);
      initSessionFolder(agentGroupId, id);
      log.info('Session created', {
        id,
        agentGroupId,
        messagingGroupId,
        threadId: lookupThreadId,
        sessionMode,
      });
      return { session, created: true };
    })();
  } catch (err) {
    if (isUniqueConstraintConflict(err)) {
      const winner = findExistingForMode(agentGroupId, messagingGroupId, threadId, sessionMode);
      if (winner) {
        log.debug('resolveSession UNIQUE conflict — returning racer winner', {
          agentGroupId,
          messagingGroupId,
          threadId,
          sessionMode,
          winnerId: winner.id,
        });
        return { session: winner, created: false };
      }
    }
    throw err;
  }
}

function findExistingForMode(
  agentGroupId: string,
  messagingGroupId: string | null,
  threadId: string | null,
  sessionMode: 'shared' | 'per-thread' | 'agent-shared',
): Session | undefined {
  if (sessionMode === 'agent-shared') {
    return findSessionByAgentGroup(agentGroupId);
  }
  if (!messagingGroupId) return undefined;
  const lookupThreadId = sessionMode === 'shared' ? null : threadId;
  return findSessionForAgent(agentGroupId, messagingGroupId, lookupThreadId);
}

export function resolveLogicalChannelSession(
  agentGroupId: string,
  logicalChannelId: string,
  messagingGroupId: string,
  threadId: string | null,
  options: { keepReplyTarget?: boolean } = {},
): { session: Session; created: boolean } {
  const keep = options.keepReplyTarget === true;
  const fastExisting = findSessionForLogicalChannel(agentGroupId, logicalChannelId);
  if (fastExisting) {
    return handleLogicalChannelExisting(fastExisting, messagingGroupId, threadId, keep);
  }

  try {
    return getDb().transaction(() => {
      const racedExisting = findSessionForLogicalChannel(agentGroupId, logicalChannelId);
      if (racedExisting) {
        return handleLogicalChannelExisting(racedExisting, messagingGroupId, threadId, keep);
      }

      const id = generateId();
      const session: Session = {
        id,
        agent_group_id: agentGroupId,
        messaging_group_id: messagingGroupId,
        thread_id: threadId,
        logical_channel_id: logicalChannelId,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: new Date().toISOString(),
      };

      createSession(session);
      initSessionFolder(agentGroupId, id);
      log.info('Logical-channel session created', { id, agentGroupId, logicalChannelId, messagingGroupId, threadId });
      return { session, created: true };
    })();
  } catch (err) {
    if (isUniqueConstraintConflict(err)) {
      const winner = findSessionForLogicalChannel(agentGroupId, logicalChannelId);
      if (winner) {
        log.debug('resolveLogicalChannelSession UNIQUE conflict — returning racer winner', {
          agentGroupId,
          logicalChannelId,
          winnerId: winner.id,
        });
        return handleLogicalChannelExisting(winner, messagingGroupId, threadId, keep);
      }
    }
    throw err;
  }
}

function handleLogicalChannelExisting(
  existing: Session,
  messagingGroupId: string,
  threadId: string | null,
  keepReplyTarget = false,
): { session: Session; created: boolean } {
  if (keepReplyTarget) return { session: existing, created: false };
  if (existing.messaging_group_id !== messagingGroupId || existing.thread_id !== threadId) {
    updateSessionOrigin(existing.id, messagingGroupId, threadId);
    return {
      session: { ...existing, messaging_group_id: messagingGroupId, thread_id: threadId },
      created: false,
    };
  }
  return { session: existing, created: false };
}

export function resolveBackendSession(agentGroupId: string): { session: Session; created: boolean } {
  const fastExisting = findBackendSession(agentGroupId);
  if (fastExisting) return { session: fastExisting, created: false };

  try {
    return getDb().transaction(() => {
      const racedExisting = findBackendSession(agentGroupId);
      if (racedExisting) return { session: racedExisting, created: false };

      const id = generateId();
      const session: Session = {
        id,
        agent_group_id: agentGroupId,
        messaging_group_id: null,
        thread_id: null,
        logical_channel_id: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: new Date().toISOString(),
      };

      createSession(session);
      initSessionFolder(agentGroupId, id);
      log.info('Backend session created', { id, agentGroupId });
      return { session, created: true };
    })();
  } catch (err) {
    if (isUniqueConstraintConflict(err)) {
      const winner = findBackendSession(agentGroupId);
      if (winner) {
        log.debug('resolveBackendSession UNIQUE conflict — returning racer winner', {
          agentGroupId,
          winnerId: winner.id,
        });
        return { session: winner, created: false };
      }
    }
    throw err;
  }
}

export function resolveAuditorRunSession(
  agentGroupId: string,
  dateStr: string,
): { session: Session; created: boolean } {
  const threadId = `auditor:${dateStr}`;
  const find = (): Session | undefined =>
    getDb()
      .prepare(
        `SELECT * FROM sessions
          WHERE agent_group_id = ? AND messaging_group_id IS NULL
            AND logical_channel_id IS NULL AND thread_id = ? AND status = 'active'
          LIMIT 1`,
      )
      .get(agentGroupId, threadId) as Session | undefined;

  const fast = find();
  if (fast) return { session: fast, created: false };

  const closed = getDb()
    .prepare(
      `SELECT * FROM sessions
        WHERE agent_group_id = ? AND messaging_group_id IS NULL
          AND logical_channel_id IS NULL AND thread_id = ? AND status = 'closed'
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .get(agentGroupId, threadId) as Session | undefined;
  if (closed && fs.existsSync(sessionDir(agentGroupId, closed.id))) {
    try {
      updateSession(closed.id, { status: 'active' });
      return { session: { ...closed, status: 'active' }, created: false };
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('UNIQUE constraint failed'))) throw err;
      const winner = find();
      if (winner) return { session: winner, created: false };
      throw err;
    }
  }

  try {
    return getDb().transaction(() => {
      const raced = find();
      if (raced) return { session: raced, created: false };
      const id = generateId();
      const session: Session = {
        id,
        agent_group_id: agentGroupId,
        messaging_group_id: null,
        thread_id: threadId,
        logical_channel_id: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: new Date().toISOString(),
      };
      createSession(session);
      initSessionFolder(agentGroupId, id);
      log.info('Auditor run session created', { id, agentGroupId, threadId });
      return { session, created: true };
    })();
  } catch (err) {
    if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
      const winner = find();
      if (winner) return { session: winner, created: false };
    }
    throw err;
  }
}

export function initSessionFolder(agentGroupId: string, sessionId: string): void {
  const dir = sessionDir(agentGroupId, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'outbox'), { recursive: true });
  fs.mkdirSync(runtimeEventsPendingDir(agentGroupId, sessionId), { recursive: true });
  fs.mkdirSync(hostOutboundPendingDir(agentGroupId, sessionId), { recursive: true });

  ensureSchema(inboundDbPath(agentGroupId, sessionId), 'inbound');
  ensureSchema(outboundDbPath(agentGroupId, sessionId), 'outbound');
}

export function writeSessionRouting(agentGroupId: string, sessionId: string): void {
  const dbPath = inboundDbPath(agentGroupId, sessionId);
  if (!fs.existsSync(dbPath)) return;

  const session = getSession(sessionId);
  if (!session) return;

  let channelType: string | null = null;
  let platformId: string | null = null;
  if (session.messaging_group_id) {
    const mg = getMessagingGroup(session.messaging_group_id);
    if (mg) {
      channelType = mg.channel_type;
      platformId = mg.platform_id;
    }
  }

  const db = openInboundDb(agentGroupId, sessionId);
  try {
    upsertSessionRouting(db, {
      channel_type: channelType,
      platform_id: platformId,
      thread_id: session.thread_id,
    });
  } finally {
    db.close();
  }
  log.debug('Session routing written', { sessionId, channelType, platformId, threadId: session.thread_id });
}

export function writeSessionMessage(
  agentGroupId: string,
  sessionId: string,
  message: {
    id: string;
    kind: string;
    timestamp: string;
    platformId?: string | null;
    channelType?: string | null;
    threadId?: string | null;
    content: string;
    processAfter?: string | null;
    recurrence?: string | null;
    trigger?: 0 | 1;
    sourceSessionId?: string | null;
    onWake?: 0 | 1;
    authenticatedActorUserId?: string | null;
    hostNotice?: boolean;
  },
): boolean {
  const guarded = applyInflowGuards(sessionId, message.id, message.content);
  for (const rj of guarded.rejections) {
    recordRuntimeEvent({
      severity: 'warn',
      summary:
        rj.reason === 'size'
          ? `Attachment rejected (over ${ATTACHMENT_SIZE_LIMIT_BYTES} bytes)`
          : 'Attachment rejected (session rate limit)',
      agentGroupId,
      sessionId,
      detail: {
        kind: 'security.attachment-rejected',
        rawName: rj.attachmentName ?? '<unnamed>',
        messageId: message.id,
        reason: rj.reason,
        observed: rj.observed,
        limit: rj.limit,
      },
    });
  }

  if (!fs.existsSync(inboundDbPath(agentGroupId, sessionId))) {
    initSessionFolder(agentGroupId, sessionId);
  }

  const content = extractAttachmentFiles(agentGroupId, sessionId, message.id, guarded.content);

  const db = openInboundDb(agentGroupId, sessionId);
  let created: boolean;
  try {
    created = insertMessage(db, {
      id: message.id,
      kind: message.kind,
      timestamp: message.timestamp,
      platformId: message.platformId ?? null,
      channelType: message.channelType ?? null,
      threadId: message.threadId ?? null,
      content,
      processAfter: message.processAfter ?? null,
      recurrence: message.recurrence ?? null,
      trigger: message.trigger ?? 1,
      sourceSessionId: message.sourceSessionId ?? null,
      onWake: message.onWake ?? 0,
      authenticatedActorUserId: message.authenticatedActorUserId ?? null,
      hostNotice: message.hostNotice === true,
    });
  } finally {
    db.close();
  }

  updateSession(sessionId, { last_active: new Date().toISOString() });
  return created;
}

export function extractAttachmentFiles(
  agentGroupId: string,
  sessionId: string,
  messageId: string,
  contentStr: string,
): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(contentStr);
  } catch {
    return contentStr;
  }

  const attachments = parsed.attachments as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(attachments)) return contentStr;

  if (!isSafeAttachmentName(messageId)) {
    log.warn('Rejecting unsafe inbound message id', { messageId, agentGroupId, sessionId });
    return contentStr;
  }

  const inboxRoot = path.join(sessionDir(agentGroupId, sessionId), 'inbox');
  let resolvedInboxDir: string | null = null;
  let inboxResolved = false;

  let changed = false;
  const isCanonicalInbound = parsed.schema === 'nanoclaw.inbound.v1';
  const kept: Array<Record<string, unknown>> = [];
  for (const att of attachments) {
    if (typeof att.data === 'string') {
      const mimeType =
        typeof att.mime_type === 'string'
          ? (att.mime_type as string)
          : typeof att.mimeType === 'string'
            ? (att.mimeType as string)
            : undefined;
      const rawName =
        typeof att.name === 'string' && att.name.length > 0
          ? (att.name as string)
          : (() => {
              const ext = extensionForMime(mimeType);
              const prefix =
                att.type === 'image'
                  ? 'image'
                  : att.type === 'video'
                    ? 'video'
                    : att.type === 'audio'
                      ? 'audio'
                      : 'attachment';
              return ext ? `${prefix}-${Date.now()}${ext}` : `${prefix}-${Date.now()}`;
            })();
      const safeName = path.basename(rawName);
      if (safeName !== rawName || safeName.includes('\0')) {
        log.warn('rejected attachment with traversal-shaped name', {
          rawName,
          agentGroupId,
          sessionId,
          messageId,
        });
        recordRuntimeEvent({
          severity: 'warn',
          summary: 'Attachment rejected (traversal name, inbound)',
          agentGroupId,
          sessionId,
          detail: {
            kind: 'security.attachment-rejected',
            rawName,
            messageId,
            reason: 'traversal',
          },
        });
        changed = true;
        continue;
      }
      let finalName = ensureExtension(safeName, mimeType);

      const bytes = Buffer.from(att.data as string, 'base64');

      if (!hasExtension(finalName)) {
        const sniffed = sniffExtension(bytes);
        if (sniffed) {
          finalName = `${finalName}${sniffed}`;
        } else {
          log.warn('Inbound attachment has no name/mime and unrecognised content; saving extensionless', {
            messageId,
            agentGroupId,
            sessionId,
            type: att.type,
          });
        }
      }

      if (!inboxResolved) {
        resolvedInboxDir = ensureContainedInboxDir(inboxRoot, messageId, { messageId, agentGroupId, sessionId });
        inboxResolved = true;
      }
      if (!resolvedInboxDir) {
        changed = true;
        continue;
      }

      const target = path.join(resolvedInboxDir, finalName);
      try {
        fs.writeFileSync(target, bytes, { flag: 'wx' });
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === 'EEXIST') {
          log.warn('Inbox attachment target already exists, refusing to overwrite', {
            messageId,
            filename: finalName,
          });
          changed = true;
          continue;
        }
        throw err;
      }

      if (isCanonicalInbound) {
        att.local_path = `inbox/${messageId}/${finalName}`;
        att.status = 'available';
      } else {
        att.localPath = `inbox/${messageId}/${finalName}`;
      }
      delete att.data;
      changed = true;
      kept.push(att);
      log.debug('Saved attachment to inbox', { messageId, filename: finalName, size: att.size });
    } else {
      kept.push(att);
    }
  }

  if (changed) parsed.attachments = kept;
  return changed ? JSON.stringify(parsed) : contentStr;
}

const duplicateKeysReported = new Set<string>();

export function openInboundDb(agentGroupId: string, sessionId: string): Database.Database {
  const db = openInboundDbRaw(inboundDbPath(agentGroupId, sessionId));
  migrateMessagesInTable(db);
  migrateSuggestedJobsTable(db);
  migrateHostSentMessagesTable(db);
  if (!duplicateKeysReported.has(sessionId)) {
    const duplicates = migrateRecoveryConstraints(db);
    if (duplicates) {
      duplicateKeysReported.add(sessionId);
      log.warn('Session database has duplicate recovery keys; unique index not created', {
        agentGroupId,
        sessionId,
        ...duplicates,
      });
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'Unique recovery index skipped: duplicate keys in the session database',
        agentGroupId,
        sessionId,
        detail: {
          kind: 'storage.duplicate-keys',
          index: duplicates.index,
          keys: [...duplicates.keys],
          duplicateKeyCount: duplicates.duplicateKeyCount,
        },
      });
    }
  }
  return db;
}

export function replaceSessionDestinations(
  agentGroupId: string,
  sessionId: string,
  destinations: readonly DestinationRow[],
): boolean {
  if (!fs.existsSync(inboundDbPath(agentGroupId, sessionId))) return false;
  const db = openInboundDb(agentGroupId, sessionId);
  try {
    replaceDestinations(
      db,
      destinations.map((row) => ({ ...row })),
    );
  } finally {
    db.close();
  }
  return true;
}

export function openOutboundDb(agentGroupId: string, sessionId: string): Database.Database {
  return openOutboundDbRaw(outboundDbPath(agentGroupId, sessionId));
}

export function sessionHasProcessingClaim(agentGroupId: string, sessionId: string): boolean {
  if (!fs.existsSync(outboundDbPath(agentGroupId, sessionId))) return false;
  let db: Database.Database | undefined;
  try {
    db = openOutboundDb(agentGroupId, sessionId);
    db.pragma('busy_timeout = 50');
    return db.prepare("SELECT 1 FROM processing_ack WHERE status = 'processing' LIMIT 1").get() !== undefined;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export interface SessionContainerDrainInspection {
  turn: 'active' | 'idle' | 'unknown';
  quiesced: boolean;
}

const HOST_STOP_ACK_KEY = 'host_stop_after_turn_ack';

export function inspectSessionContainerDrain(
  agentGroupId: string,
  sessionId: string,
  incarnationId: string,
): SessionContainerDrainInspection {
  let db: Database.Database | undefined;
  try {
    db = openOutboundDb(agentGroupId, sessionId);
    db.pragma('busy_timeout = 50');
    const rows = db
      .prepare("SELECT key, value FROM session_state WHERE key IN ('current_turn', ?)")
      .all(HOST_STOP_ACK_KEY) as Array<{ key: string; value: string }>;
    const currentTurnRow = rows.find((row) => row.key === 'current_turn');
    const stopAckRow = rows.find((row) => row.key === HOST_STOP_ACK_KEY);
    if (!currentTurnRow) return { turn: 'unknown', quiesced: false };

    const state = JSON.parse(currentTurnRow.value) as Record<string, unknown>;
    if (
      state.schemaVersion !== 1 ||
      state.sessionId !== sessionId ||
      state.incarnationId !== incarnationId ||
      typeof state.classification !== 'string'
    ) {
      return { turn: 'unknown', quiesced: false };
    }

    let quiesced = false;
    if (stopAckRow) {
      const ack = JSON.parse(stopAckRow.value) as Record<string, unknown>;
      quiesced = ack.schemaVersion === 1 && ack.sessionId === sessionId && ack.incarnationId === incarnationId;
    }
    return { turn: state.classification === 'no-turn' ? 'idle' : 'active', quiesced };
  } catch {
    return { turn: 'unknown', quiesced: false };
  } finally {
    db?.close();
  }
}

export interface HostOutboundMessage extends OutboundMessage {
  timestamp: string;
}

export interface QueuedHostOutboundMessage {
  filePath: string;
  message: HostOutboundMessage;
}

function safeQueueStem(id: string, timestamp: string): string {
  const safeTime = timestamp.replace(/[^0-9A-Za-z_-]/g, '-');
  const safeId = id.replace(/[^0-9A-Za-z_-]/g, '-');
  return `${safeTime}-${safeId}`;
}

function isHostOutboundMessage(value: unknown): value is HostOutboundMessage {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<HostOutboundMessage>;
  return (
    typeof row.id === 'string' &&
    typeof row.kind === 'string' &&
    typeof row.timestamp === 'string' &&
    (row.platform_id === null || typeof row.platform_id === 'string') &&
    (row.channel_type === null || typeof row.channel_type === 'string') &&
    (row.thread_id === null || typeof row.thread_id === 'string') &&
    typeof row.content === 'string' &&
    (row.in_reply_to === null || row.in_reply_to === undefined || typeof row.in_reply_to === 'string')
  );
}

export function openOutboundDbRw(agentGroupId: string, sessionId: string): Database.Database {
  return openOutboundDbRwRaw(outboundDbPath(agentGroupId, sessionId));
}

export function writeOutboundDirect(
  agentGroupId: string,
  sessionId: string,
  message: {
    id: string;
    kind: string;
    platformId: string | null;
    channelType: string | null;
    threadId: string | null;
    content: string;
    inReplyTo?: string | null;
  },
): void {
  const timestamp = new Date().toISOString();
  const row: HostOutboundMessage = {
    id: message.id,
    kind: message.kind,
    timestamp,
    platform_id: message.platformId,
    channel_type: message.channelType,
    thread_id: message.threadId,
    content: message.content,
    in_reply_to: message.inReplyTo ?? null,
  };
  const dir = hostOutboundPendingDir(agentGroupId, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const stem = safeQueueStem(message.id, timestamp);
  const nonce = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  const tmpPath = path.join(dir, `${stem}.${nonce}.tmp`);
  const finalPath = path.join(dir, `${stem}.${nonce}.json`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(row)}\n`, { flag: 'wx' });
  fs.renameSync(tmpPath, finalPath);
}

export function readHostOutboundPending(agentGroupId: string, sessionId: string): QueuedHostOutboundMessage[] {
  const dir = hostOutboundPendingDir(agentGroupId, sessionId);
  if (!fs.existsSync(dir)) return [];
  const out: QueuedHostOutboundMessage[] = [];
  for (const name of fs
    .readdirSync(dir)
    .filter((entry) => entry.endsWith('.json'))
    .sort()) {
    const filePath = path.join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      quarantineHostOutboundFile(filePath);
      continue;
    }
    if (!isHostOutboundMessage(parsed)) {
      quarantineHostOutboundFile(filePath);
      continue;
    }
    out.push({ filePath, message: { ...parsed, in_reply_to: parsed.in_reply_to ?? null } });
  }
  return out;
}

function quarantineHostOutboundFile(filePath: string): void {
  try {
    fs.renameSync(filePath, `${filePath}.bad`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        fs.renameSync(filePath, `${filePath}.bad.${Date.now()}`);
      } catch (retryErr) {
        log.warn('Failed to quarantine malformed host outbound queue file', { filePath, err: retryErr });
      }
      return;
    }
    log.warn('Failed to quarantine malformed host outbound queue file', { filePath, err });
  }
}

export function clearHostOutboundPendingFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function writeHostOutboxFile(
  agentGroupId: string,
  sessionId: string,
  messageId: string,
  filename: string,
  bytes: Buffer,
): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(messageId) || !isSafeAttachmentName(filename))
    throw new Error('Unsafe Host outbox identity');
  const base = path.join(sessionDir(agentGroupId, sessionId), 'outbox');
  fs.mkdirSync(base, { recursive: true });
  if (fs.lstatSync(base).isSymbolicLink()) throw new Error('Unsafe Host outbox directory');
  const target = path.join(base, messageId);
  fs.mkdirSync(target, { recursive: true });
  if (fs.lstatSync(target).isSymbolicLink()) throw new Error('Unsafe Host message outbox directory');
  const temporary = path.join(target, `${filename}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, path.join(target, filename));
}

export function readOutboxFiles(
  agentGroupId: string,
  sessionId: string,
  messageId: string,
  filenames: string[],
): OutboundFile[] | undefined {
  if (!isSafeAttachmentName(messageId)) {
    log.warn('Rejecting unsafe outbox message id', { messageId });
    return undefined;
  }

  const outboxDir = path.join(sessionDir(agentGroupId, sessionId), 'outbox', messageId);
  if (!fs.existsSync(outboxDir)) {
    reportMissingOutbox(agentGroupId, sessionId, messageId, filenames, 'outbox directory missing');
    return undefined;
  }

  let realOutboxDir: string;
  try {
    const stat = fs.lstatSync(outboxDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      log.warn('Rejecting unsafe outbox directory', { messageId, outboxDir });
      return undefined;
    }
    realOutboxDir = fs.realpathSync(outboxDir);
  } catch (err) {
    log.warn('Failed to inspect outbox directory', { messageId, err });
    return undefined;
  }

  const files: OutboundFile[] = [];
  for (const filename of filenames) {
    if (!isSafeAttachmentName(filename)) {
      log.warn('Refused unsafe outbox filename, would escape outbox', { messageId, filename });
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'Attachment rejected (traversal name, outbox)',
        agentGroupId,
        sessionId,
        detail: {
          kind: 'security.attachment-rejected',
          rawName: filename,
          messageId,
          reason: 'traversal',
        },
      });
      continue;
    }

    const filePath = path.join(outboxDir, filename);
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        log.warn('Rejecting unsafe outbox file', { messageId, filename });
        continue;
      }
      const realFilePath = fs.realpathSync(filePath);
      if (!isPathInside(realOutboxDir, realFilePath)) {
        log.warn('Rejecting outbox file outside message directory', { messageId, filename });
        continue;
      }
      files.push({
        filename,
        data: fs.readFileSync(realFilePath),
        mimeType: mimeForFilename(filename),
      });
    } catch {
      log.warn('Outbox file not found', { messageId, filename });
    }
  }
  if (files.length < filenames.length) {
    const missing = filenames.filter((name) => !files.some((file) => file.filename === name));
    reportMissingOutbox(agentGroupId, sessionId, messageId, missing, 'declared file absent from outbox');
  }
  return files.length > 0 ? files : undefined;
}

function reportMissingOutbox(
  agentGroupId: string,
  sessionId: string,
  messageId: string,
  filenames: string[],
  reason: string,
): void {
  if (filenames.length === 0) return;
  log.warn('Outbound attachment declared but not found in outbox', { messageId, filenames, reason });
  recordRuntimeEvent({
    severity: 'warn',
    summary: `Outbound attachment missing (${reason})`,
    agentGroupId,
    sessionId,
    detail: {
      kind: 'delivery.attachment-missing',
      messageId,
      filenames,
      missingCount: filenames.length,
      reason,
    },
  });
}

export function clearOutbox(
  agentGroupId: string,
  sessionId: string,
  messageId: string,
  delivered: readonly { filename: string }[] = [],
): void {
  if (!isSafeAttachmentName(messageId)) {
    log.warn('Rejecting unsafe outbox cleanup message id', { messageId });
    return;
  }

  const outboxDir = path.join(sessionDir(agentGroupId, sessionId), 'outbox', messageId);
  if (!fs.existsSync(outboxDir)) return;
  try {
    const stat = fs.lstatSync(outboxDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      log.warn('Rejecting unsafe outbox cleanup directory', { messageId, outboxDir });
      return;
    }
    const realOutboxBase = fs.realpathSync(path.join(sessionDir(agentGroupId, sessionId), 'outbox'));
    const realOutboxDir = fs.realpathSync(outboxDir);
    if (!isPathInside(realOutboxBase, realOutboxDir)) {
      log.warn('Rejecting outbox cleanup outside session outbox', { messageId, outboxDir });
      return;
    }
    if (delivered.length > 0) {
      try {
        retainDeliveredImages(
          realOutboxDir,
          sentImagesDir(agentGroupId, sessionId),
          messageId,
          delivered.map((file) => file.filename),
        );
      } catch (err) {
        log.warn('Keeping delivered images failed', { agentGroupId, sessionId, messageId, err });
      }
    }
    fs.rmSync(realOutboxDir, { recursive: true, force: true });
  } catch (err) {
    log.warn('Outbox cleanup failed (message already delivered)', {
      agentGroupId,
      sessionId,
      messageId,
      err,
    });
  }
}

export function readPendingMessageIds(agentGroupId: string, sessionId: string, nowIso: string): Set<string> {
  const inPath = inboundDbPath(agentGroupId, sessionId);
  if (!fs.existsSync(inPath)) return new Set();
  const db = openInboundDb(agentGroupId, sessionId);
  try {
    const rows = db
      .prepare('SELECT id FROM messages_in WHERE process_after IS NOT NULL AND process_after > ?')
      .all(nowIso) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  } finally {
    db.close();
  }
}

export function markContainerRunning(sessionId: string): void {
  updateSession(sessionId, { container_status: 'running', last_active: new Date().toISOString() });
}

export function markContainerStopped(sessionId: string): void {
  updateSession(sessionId, { container_status: 'stopped' });
}
