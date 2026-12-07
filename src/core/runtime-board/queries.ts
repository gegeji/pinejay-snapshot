import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import fs from 'node:fs';

import Database from 'better-sqlite3';

import type { EventsResponse } from '../../shared/contracts/shared/runtime-board-wire.js';
import type * as Wire from '../../shared/contracts/shared/session-detail-wire.js';
import type { MessageRef } from '../../shared/i18n/messages.js';

import { countRuntimeEvents, getRuntimeEventsForCausation } from '../../shared/db/runtime-events.js';
import { getAllSessions, getSession } from '../../shared/db/sessions.js';
import { getAgentGroup, getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { resolveSessionRoute } from '../../shared/groups-host/group-config.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { getLogicalChannel } from '../../shared/db/logical-channels.js';
import { getTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { sessionNameOf, topicNameOf } from './session-naming.js';
import { getNmemAuditReportSummariesByTaskIds } from '../../shared/db/nmem-audit-reports.js';
import type { NmemAuditOutcome, NmemAuditSeverity } from '../../shared/db/nmem-audit-reports.js';
import { getNmemAuditSubmissionSummariesByTaskIds } from '../../shared/db/nmem-audit-submissions.js';
import type { NmemAuditSubmissionStatus } from '../../shared/db/nmem-audit-submissions.js';
import {
  channelRuntime,
  RuntimeRouteConfigurationError,
  runtimeRouteProblem,
  type RuntimeRouteProblem,
} from '../../shared/groups-host/runtime-routes.js';
import { inboundDbPath, outboundDbPath, sessionDir } from '../session/session-manager.js';
import { isLegitimateDbMissing } from '../../shared/util/legitimate-missing.js';
import { InvalidQueryError } from './http-errors.js';
import { getRuntimeEvents, getRuntimeEventChain } from './query-events.js';
import { readSessionLogs } from './session-logs.js';
import { getCachedSnapshot, getCachedSnapshotBodyWithEtag, type SnapshotBody } from './snapshot-cache.js';
import { readSessionTranscript, TranscriptCursorError } from './transcript.js';
import type { SessionTranscript } from './transcript.js';
import type { SessionEvidenceReader } from '../../shared/contracts/host-service.js';
import type { RuntimeEventSeverity } from '../../shared/contracts/shared/runtime-event-kinds.js';
import type { EventView, RuntimeBoardSnapshotV2 } from './types-v2.js';
import { loadTurnRunEvidence, TURN_INBOUND_SQL, TURN_TIME_SQL } from './session-turns.js';

export { InvalidQueryError } from './http-errors.js';

const ALL_SEVERITIES: RuntimeEventSeverity[] = ['info', 'warn', 'error', 'critical'];
const MAX_EVENTS_LIMIT = 1000;
const DEFAULT_EVENTS_LIMIT = 200;
const MAX_TASKS_LIMIT = 100;
const DEFAULT_TASKS_LIMIT = 10;
const MAX_EVENT_CHAIN_DEPTH = 10;
const SESSION_PROCESSING_WINDOW = 50;
const SESSION_RECENT_OUTBOUND_WINDOW = 100;
const SESSION_RECENT_INBOUND_WINDOW = 100;
const DEFAULT_CONVERSATION_LIMIT = 50;
const MAX_CONVERSATION_LIMIT = 200;
const CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT = 25;
const CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT = 500;
const CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES = 256 * 1024;
const CONVERSATION_VISIBLE_OUTBOUND_KINDS = [
  'chat',
  'chat-sdk',
  'widget_attachment',
  'image',
  'photo',
  'file',
  'document',
  'audio',
  'voice',
  'video',
] as const;
const CONVERSATION_VISIBLE_OUTBOUND_SQL = CONVERSATION_VISIBLE_OUTBOUND_KINDS.map((kind) => `'${kind}'`).join(', ');
const DEFAULT_TRANSCRIPT_LIMIT = 200;
const MAX_TRANSCRIPT_LIMIT = 1000;
const DEFAULT_LOGS_LIMIT = 200;
const MAX_LOGS_LIMIT = 1000;

export function queryRuntimeBoardSnapshotV2(): RuntimeBoardSnapshotV2 {
  return getCachedSnapshot();
}

export function queryRuntimeBoardSnapshotBody(params: URLSearchParams): SnapshotBody {
  return getCachedSnapshotBodyWithEtag(params.get('view') === 'shell' ? 'shell' : 'full');
}

export type { EventsResponse };

export function queryRuntimeBoardEvents(params: URLSearchParams): EventsResponse {
  const limit = parseLimit(params.get('limit'), DEFAULT_EVENTS_LIMIT, MAX_EVENTS_LIMIT);
  const severities = parseSeverities(params.get('severities'));
  const since = parseSince(params.get('since'));
  const before = parseSince(params.get('before'));
  const beforeId = trimOrUndefined(params.get('beforeId'));
  const sessionId = trimOrUndefined(params.get('sessionId'));
  const agentGroupId = trimOrUndefined(params.get('agentGroupId'));
  const taskId = trimOrUndefined(params.get('taskId'));
  const kinds = parseCsv(params.get('kinds'));
  const count = parseCountFlag(params.get('count'));

  const events = getRuntimeEvents({
    limit,
    sinceOccurredAt: since,
    beforeOccurredAt: before,
    beforeId,
    severities,
    sessionId,
    agentGroupId,
    taskId,
    kinds,
  });

  const hasMore = events.length === limit;
  const last = events.length > 0 ? events[events.length - 1] : null;
  const page = { events, hasMore, nextSince: last?.occurredAt ?? null, nextBeforeId: last?.id ?? null };
  if (!count) return page;
  const total = countRuntimeEvents({ sinceOccurredAt: since, severities, sessionId, agentGroupId, taskId, kinds });
  return { ...page, total };
}

function parseCountFlag(raw: string | null): boolean {
  if (raw === null || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new InvalidQueryError(`invalid count: ${raw}`);
}

export interface EventChainResponse {
  events: EventView[];
}

export function queryRuntimeBoardEventChain(eventId: string): EventChainResponse {
  if (!eventId) throw new InvalidQueryError('eventId is required');
  return { events: getRuntimeEventChain(eventId, MAX_EVENT_CHAIN_DEPTH) };
}

type ProcessingRow = Wire.SessionProcessingRow;
type SessionCurrentToolRow = Wire.SessionCurrentToolRow;
type OutboundRow = Wire.SessionOutboundRow;
type InboundChatRow = Wire.SessionInboundRow;
interface TaskRow {
  id: string;
  series_id: string | null;
  status: string;
  timestamp: string;
  process_after: string | null;
  recurrence: string | null;
  tries: number;
  content: string;
}

export interface TaskSeriesRun extends TaskRow {
  audit_submission_status: NmemAuditSubmissionStatus | null;
  audit_submission_count: number;
  audit_submission_error: string | null;
  audit_submission_error_code: string | null;
  audit_outcome: NmemAuditOutcome | null;
  audit_severity: NmemAuditSeverity | null;
  primary_issue: string | null;
}

export type SessionDrawerResponse = Wire.SessionDrawerResponse<ProductFailure>;

export interface SessionDrawerOptions {
  sessionEvidenceReaders?: readonly SessionEvidenceReader[];
  inboundPathFor?: (agentGroupId: string, sessionId: string) => string;
  outboundPathFor?: (agentGroupId: string, sessionId: string) => string;
}

interface ConversationCursorV1 {
  v: 1;
  sortTime: number;
  id: string;
  source: 'inbound' | 'outbound';
}

interface ConversationAnchor {
  source: 'inbound' | 'outbound';
  id: string;
  timestamp: string;
  sortTime: number;
  inbound?: InboundChatRow;
  outbound?: OutboundRow;
}

const CONVERSATION_SOURCE_ORDER: Record<ConversationAnchor['source'], number> = { inbound: 1, outbound: 0 };

function encodeConversationCursor(anchor: ConversationAnchor): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      sortTime: anchor.sortTime,
      id: anchor.id,
      source: anchor.source,
    } satisfies ConversationCursorV1),
  ).toString('base64url');
}

function decodeConversationCursor(value: string | null): ConversationCursorV1 | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<ConversationCursorV1>;
    if (
      parsed.v !== 1 ||
      typeof parsed.sortTime !== 'number' ||
      !Number.isFinite(parsed.sortTime) ||
      typeof parsed.id !== 'string' ||
      (parsed.source !== 'inbound' && parsed.source !== 'outbound')
    ) {
      throw new Error('shape');
    }
    return parsed as ConversationCursorV1;
  } catch {
    throw new InvalidQueryError('conversation cursor is invalid');
  }
}

export type SessionConversationResponse = Wire.SessionConversationResponse<ProductFailure>;

export function querySessionConversation(
  sessionId: string,
  params: URLSearchParams,
  options: SessionDrawerOptions = {},
): SessionConversationResponse {
  if (!sessionId) throw new InvalidQueryError('sessionId is required');
  const limit = parseLimit(params.get('limit'), DEFAULT_CONVERSATION_LIMIT, MAX_CONVERSATION_LIMIT);
  const cursor = decodeConversationCursor(params.get('cursor'));
  const session = getSession(sessionId);
  if (!session) {
    return {
      session: null,
      inbound: [],
      outbound: [],
      processing: [],
      outboundTruncated: false,
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
  }
  const ag = getAgentGroup(session.agent_group_id);
  if (!ag) {
    return {
      session: { id: session.id, agentGroupId: session.agent_group_id },
      inbound: [],
      outbound: [],
      processing: [],
      outboundTruncated: false,
      hasMore: false,
      nextCursor: null,
      readErrors: [
        {
          source: 'inbound',
          message: 'agent group is unavailable',
          failure: productFailure('session_read_failed', {}),
        },
      ],
    };
  }

  const inboundPathFor = options.inboundPathFor ?? inboundDbPath;
  const outboundPathFor = options.outboundPathFor ?? outboundDbPath;
  const readErrors: SessionConversationResponse['readErrors'] = [];
  const anchors: ConversationAnchor[] = [];

  const cursorParams = (source: ConversationAnchor['source']) => ({
    sortTime: cursor?.sortTime ?? null,
    sameTimeAll: cursor && CONVERSATION_SOURCE_ORDER[source] < CONVERSATION_SOURCE_ORDER[cursor.source] ? 1 : 0,
    sameSource: cursor?.source === source ? 1 : 0,
    id: cursor?.id ?? '',
    limit: limit + 1,
  });

  try {
    const inDb = new Database(inboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
    try {
      const rows = inDb
        .prepare(
          `SELECT id, seq, kind, timestamp, status, content, channel_type, turn_id,
                  COALESCE(julianday(timestamp), 0) AS sort_time
           FROM messages_in
           WHERE kind IN ('chat', 'chat-sdk')
             AND (
               @sortTime IS NULL
               OR COALESCE(julianday(timestamp), 0) < @sortTime
               OR (
                 COALESCE(julianday(timestamp), 0) = @sortTime
                 AND (@sameTimeAll = 1 OR (@sameSource = 1 AND id < @id))
               )
             )
           ORDER BY sort_time DESC, id DESC
           LIMIT @limit`,
        )
        .all(cursorParams('inbound')) as Array<InboundChatRow & { sort_time: number }>;
      anchors.push(
        ...rows.map(({ sort_time: sortTime, ...row }) => ({
          source: 'inbound' as const,
          id: row.id,
          timestamp: row.timestamp,
          sortTime,
          inbound: row,
        })),
      );
    } finally {
      inDb.close();
    }
  } catch (err) {
    if (!isLegitimateDbMissing(err)) {
      readErrors.push({
        source: 'inbound',
        failure: productFailure('session_conversation_read_failed', {}),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let outboundReadable = false;
  try {
    const outDb = new Database(outboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
    try {
      const rows = outDb
        .prepare(
          `SELECT id, in_reply_to, timestamp, kind,
                  CASE
                    WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN content
                    ELSE ''
                  END AS content,
                  CASE
                    WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN 0
                    ELSE 1
                  END AS content_truncated,
                  channel_type,
                  COALESCE(julianday(timestamp), 0) AS sort_time
           FROM messages_out
           WHERE in_reply_to IS NULL
             AND kind IN (${CONVERSATION_VISIBLE_OUTBOUND_SQL})
             AND (
               @sortTime IS NULL
               OR COALESCE(julianday(timestamp), 0) < @sortTime
               OR (
                 COALESCE(julianday(timestamp), 0) = @sortTime
                 AND (@sameTimeAll = 1 OR (@sameSource = 1 AND id < @id))
               )
             )
           ORDER BY sort_time DESC, id DESC
           LIMIT @limit`,
        )
        .all(cursorParams('outbound')) as Array<
        Omit<OutboundRow, 'delivery_status' | 'delivered_at'> & { sort_time: number }
      >;
      anchors.push(
        ...rows.map(({ sort_time: sortTime, ...row }) => ({
          source: 'outbound' as const,
          id: row.id,
          timestamp: row.timestamp,
          sortTime,
          outbound: { ...row, delivery_status: null, delivered_at: null },
        })),
      );
      outboundReadable = true;
    } finally {
      outDb.close();
    }
  } catch (err) {
    if (!isLegitimateDbMissing(err)) {
      readErrors.push({
        source: 'outbound',
        failure: productFailure('session_conversation_read_failed', {}),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  anchors.sort((a, b) => {
    if (a.sortTime !== b.sortTime) return b.sortTime - a.sortTime;
    const sourceDelta = CONVERSATION_SOURCE_ORDER[b.source] - CONVERSATION_SOURCE_ORDER[a.source];
    if (sourceDelta !== 0) return sourceDelta;
    return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
  });
  const hasMore = anchors.length > limit;
  const selectedAnchors = anchors.slice(0, limit);
  const nextCursor = hasMore && selectedAnchors.length > 0 ? encodeConversationCursor(selectedAnchors.at(-1)!) : null;
  const inbound = selectedAnchors.flatMap((anchor) => (anchor.inbound ? [anchor.inbound] : []));
  const turnIds = inbound.flatMap((row) => (row.turn_id ? [row.turn_id] : []));
  if (turnIds.length > 0) {
    for (const reader of options.sessionEvidenceReaders ?? []) {
      try {
        const evidence = reader.read(session.id, turnIds);
        for (const row of inbound) {
          row.turnEvidence =
            evidence.find((turn) => turn.turnId === row.turn_id && turn.messageId === row.id) ?? row.turnEvidence;
        }
      } catch (err) {
        readErrors.push({
          source: 'central',
          failure: productFailure('session_conversation_read_failed', {}),
          message: `${reader.name}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }
  const standaloneOutbound = selectedAnchors.flatMap((anchor) => (anchor.outbound ? [anchor.outbound] : []));
  let outboundTruncated = standaloneOutbound.some((row) => row.content_truncated === 1);
  let outbound: OutboundRow[];
  let processing: ProcessingRow[] = [];

  if (outboundReadable && (inbound.length > 0 || standaloneOutbound.length > 0)) {
    try {
      const outDb = new Database(outboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
      try {
        const inboundIds = inbound.map((row) => row.id);
        let boundRows: OutboundRow[] = [];
        if (inboundIds.length > 0) {
          const ranked = outDb
            .prepare(
              `WITH ranked AS (
                 SELECT id, in_reply_to, timestamp, kind,
                        CASE
                          WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN content
                          ELSE ''
                        END AS content,
                        CASE
                          WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN 0
                          ELSE 1
                        END AS content_truncated,
                        channel_type,
                        ROW_NUMBER() OVER (
                          PARTITION BY in_reply_to
                          ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
                        ) AS rank_no
                 FROM messages_out
                 WHERE in_reply_to IN (${inboundIds.map(() => '?').join(',')})
               )
               SELECT *
               FROM ranked
               WHERE rank_no <= ${CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT + 1}
               ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
               LIMIT ${CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT + 1}`,
            )
            .all(...inboundIds) as Array<Omit<OutboundRow, 'delivery_status' | 'delivered_at'> & { rank_no: number }>;
          outboundTruncated =
            outboundTruncated ||
            ranked.length > CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT ||
            ranked.some(
              (row) => row.rank_no > CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT || row.content_truncated === 1,
            );
          boundRows = ranked
            .filter((row) => row.rank_no <= CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT)
            .slice(0, CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT)
            .map(({ rank_no: _rankNo, ...row }) => ({
              ...row,
              delivery_status: null,
              delivered_at: null,
            }));
        }
        outbound = [...boundRows, ...standaloneOutbound];
        processing =
          inboundIds.length === 0
            ? []
            : (outDb
                .prepare(
                  `SELECT message_id, status, status_changed
                   FROM processing_ack
                   WHERE message_id IN (${inboundIds.map(() => '?').join(',')})
                   ORDER BY status_changed DESC`,
                )
                .all(...inboundIds) as ProcessingRow[]);
      } finally {
        outDb.close();
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({
          source: 'outbound',
          failure: productFailure('session_conversation_read_failed', {}),
          message: err instanceof Error ? err.message : String(err),
        });
      }
      outbound = standaloneOutbound;
    }
  } else {
    outbound = standaloneOutbound;
  }

  if (outbound.length > 0) {
    try {
      const inDb = new Database(inboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
      try {
        const deliveries = inDb
          .prepare(
            `SELECT message_out_id, status, delivered_at
             FROM delivered
             WHERE message_out_id IN (${outbound.map(() => '?').join(',')})`,
          )
          .all(...outbound.map((row) => row.id)) as Array<{
          message_out_id: string;
          status: string;
          delivered_at: string;
        }>;
        const deliveryById = new Map(deliveries.map((row) => [row.message_out_id, row]));
        outbound = outbound.map((row) => ({
          ...row,
          delivery_status: deliveryById.get(row.id)?.status ?? null,
          delivered_at: deliveryById.get(row.id)?.delivered_at ?? null,
        }));
      } finally {
        inDb.close();
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({
          source: 'inbound',
          failure: productFailure('session_conversation_read_failed', {}),
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    session: { id: session.id, agentGroupId: session.agent_group_id },
    inbound,
    outbound,
    processing,
    outboundTruncated,
    hasMore,
    nextCursor,
    readErrors,
  };
}

export function queryRuntimeBoardSessionDrawer(
  sessionId: string,
  options: SessionDrawerOptions = {},
): SessionDrawerResponse {
  if (!sessionId) throw new InvalidQueryError('sessionId is required');

  const session = getSession(sessionId);
  if (!session) {
    return {
      session: null,
      processing: [],
      currentTool: null,
      outboundTruncated: false,
      recentInbound: [],
      recentOutbound: [],
      readErrors: [],
    };
  }

  const readErrors: SessionDrawerResponse['readErrors'] = [];

  const ag = getAgentGroup(session.agent_group_id);
  let processing: ProcessingRow[] = [];
  let currentTool: SessionCurrentToolRow | null = null;
  let recentInbound: InboundChatRow[] = [];
  let recentOutbound: OutboundRow[] = [];
  let drawerOutboundTruncated = false;
  let conversationTurnCount: number | null = null;
  let todayTurnCount: number | null = null;
  let scheduledTurnCount: number | null = null;
  let todayScheduledTurnCount: number | null = null;
  const inboundPathFor = options.inboundPathFor ?? inboundDbPath;
  const outboundPathFor = options.outboundPathFor ?? outboundDbPath;

  if (ag) {
    try {
      const inDb = new Database(inboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
      try {
        recentInbound = inDb
          .prepare(
            `SELECT id, seq, kind, timestamp, status, content, channel_type, turn_id
             FROM messages_in
             WHERE kind IN ('chat', 'chat-sdk')
             ORDER BY timestamp DESC
             LIMIT ${SESSION_RECENT_INBOUND_WINDOW}`,
          )
          .all() as InboundChatRow[];
        loadTurnRunEvidence(inDb, outboundPathFor(ag.id, session.id), session.id);
        const counts = inDb
          .prepare(
            `SELECT COUNT(*) AS total,
                    SUM(CASE WHEN date(${TURN_TIME_SQL}, '+8 hours') = date('now', '+8 hours') THEN 1 ELSE 0 END) AS today,
                    SUM(CASE WHEN kind = 'task' THEN 1 ELSE 0 END) AS scheduled,
                    SUM(CASE WHEN kind = 'task' AND date(${TURN_TIME_SQL}, '+8 hours') = date('now', '+8 hours') THEN 1 ELSE 0 END) AS todayScheduled
             FROM messages_in
             WHERE ${TURN_INBOUND_SQL}`,
          )
          .get() as { total: number; today: number | null; scheduled: number | null; todayScheduled: number | null };
        conversationTurnCount = counts.total;
        todayTurnCount = counts.today ?? 0;
        scheduledTurnCount = counts.scheduled ?? 0;
        todayScheduledTurnCount = counts.todayScheduled ?? 0;
      } finally {
        inDb.close();
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({
          source: 'inbound',
          failure: productFailure('session_read_failed', {}),
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    try {
      const outDb = new Database(outboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
      try {
        processing = outDb
          .prepare(
            `SELECT message_id, status, status_changed
             FROM processing_ack
             ORDER BY status_changed DESC
             LIMIT ${SESSION_PROCESSING_WINDOW}`,
          )
          .all() as ProcessingRow[];
        const toolRow = outDb
          .prepare(
            `SELECT current_tool, tool_started_at, tool_declared_timeout_ms
             FROM container_state
             WHERE id = 1 AND current_tool IS NOT NULL AND tool_started_at IS NOT NULL`,
          )
          .get() as
          { current_tool: string; tool_started_at: string; tool_declared_timeout_ms: number | null } | undefined;
        currentTool = toolRow
          ? {
              tool: toolRow.current_tool,
              startedAt: toolRow.tool_started_at,
              declaredTimeoutMs: toolRow.tool_declared_timeout_ms,
            }
          : null;
        const inboundIds = recentInbound.map((row) => row.id);
        const rankedBoundRows =
          inboundIds.length === 0
            ? []
            : (outDb
                .prepare(
                  `WITH ranked AS (
                     SELECT id, in_reply_to, timestamp, kind,
                            CASE
                              WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN content
                              ELSE ''
                            END AS content,
                            CASE
                              WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN 0
                              ELSE 1
                            END AS content_truncated,
                            channel_type,
                            ROW_NUMBER() OVER (
                              PARTITION BY in_reply_to
                              ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
                            ) AS rank_no
                     FROM messages_out
                     WHERE in_reply_to IN (${inboundIds.map(() => '?').join(',')})
                   )
                   SELECT * FROM ranked
                   WHERE rank_no <= ${CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT + 1}
                   ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
                   LIMIT ${CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT + 1}`,
                )
                .all(...inboundIds) as Array<
                Omit<OutboundRow, 'delivery_status' | 'delivered_at'> & { rank_no: number }
              >);
        drawerOutboundTruncated =
          rankedBoundRows.length > CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT ||
          rankedBoundRows.some(
            (row) => row.rank_no > CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT || row.content_truncated === 1,
          );
        const boundRows = rankedBoundRows
          .filter((row) => row.rank_no <= CONVERSATION_BOUND_OUTBOUND_PER_INBOUND_LIMIT)
          .slice(0, CONVERSATION_BOUND_OUTBOUND_TOTAL_LIMIT)
          .map(({ rank_no: _rankNo, ...row }) => row);
        const unboundRows = outDb
          .prepare(
            `SELECT id, in_reply_to, timestamp, kind,
                    CASE
                      WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN content
                      ELSE ''
                    END AS content,
                    CASE
                      WHEN length(CAST(content AS BLOB)) <= ${CONVERSATION_OUTBOUND_CONTENT_MAX_BYTES} THEN 0
                      ELSE 1
                    END AS content_truncated,
                    channel_type
             FROM messages_out
             WHERE in_reply_to IS NULL
             ORDER BY timestamp DESC
             LIMIT ${SESSION_RECENT_OUTBOUND_WINDOW}`,
          )
          .all() as Array<Omit<OutboundRow, 'delivery_status' | 'delivered_at'>>;
        drawerOutboundTruncated = drawerOutboundTruncated || unboundRows.some((row) => row.content_truncated === 1);
        recentOutbound = [...boundRows, ...unboundRows].map((row) => ({
          ...row,
          delivery_status: null,
          delivered_at: null,
        }));
      } finally {
        outDb.close();
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({
          source: 'outbound',
          failure: productFailure('session_read_failed', {}),
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (recentOutbound.length > 0) {
      try {
        const inDb = new Database(inboundPathFor(ag.id, session.id), { readonly: true, fileMustExist: true });
        try {
          const rows = inDb
            .prepare(
              `SELECT message_out_id, status, delivered_at
               FROM delivered
               WHERE message_out_id IN (${recentOutbound.map(() => '?').join(',')})`,
            )
            .all(...recentOutbound.map((row) => row.id)) as Array<{
            message_out_id: string;
            status: string;
            delivered_at: string;
          }>;
          const deliveryById = new Map(rows.map((row) => [row.message_out_id, row]));
          recentOutbound = recentOutbound.map((row) => ({
            ...row,
            delivery_status: deliveryById.get(row.id)?.status ?? null,
            delivered_at: deliveryById.get(row.id)?.delivered_at ?? null,
          }));
        } finally {
          inDb.close();
        }
      } catch (err) {
        if (!isLegitimateDbMissing(err)) {
          readErrors.push({
            source: 'inbound',
            failure: productFailure('session_read_failed', {}),
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  let provider: string | null = null;
  let model: string | null = null;
  let routeError: RuntimeRouteProblem | null = null;
  try {
    const runtimeRoute = resolveSessionRoute(session);
    provider = channelRuntime(runtimeRoute.route.channel);
    model = runtimeRoute.route.model;
  } catch (err) {
    if (!(err instanceof RuntimeRouteConfigurationError)) throw err;
    routeError = runtimeRouteProblem(err);
  }
  const messagingGroup = session.messaging_group_id ? getMessagingGroup(session.messaging_group_id) : undefined;
  const channelType =
    messagingGroup?.channel_type ??
    recentInbound.find((row) => row.channel_type)?.channel_type ??
    recentOutbound.find((row) => row.channel_type)?.channel_type ??
    null;

  return {
    session: {
      id: session.id,
      agentGroupId: session.agent_group_id,
      status: session.status,
      containerStatus: session.container_status,
      agentProvider: provider,
      model,
      routeError,
      createdAt: session.created_at,
      lastActive: session.last_active,
      sessionName: sessionNameOf(
        session,
        session.logical_channel_id ? getLogicalChannel(session.logical_channel_id)?.name : undefined,
        ag?.name ?? session.agent_group_id,
      ),
      topicName: topicNameOf(session, (threadId) => getTopicTitle(threadId)),
      channelType,
      conversationTurnCount,
      todayTurnCount,
      scheduledTurnCount,
      todayScheduledTurnCount,
    },
    processing,
    currentTool,
    outboundTruncated: drawerOutboundTruncated,
    recentInbound,
    recentOutbound,
    readErrors,
  };
}

export type SessionTranscriptResponse = Wire.SessionTranscriptResponse<MessageRef, ProductFailure>;

export function querySessionTranscript(
  sessionId: string,
  params: URLSearchParams,
  options: { sessionDirFor?: (agentGroupId: string, sessionId: string) => string } = {},
): SessionTranscriptResponse {
  if (!sessionId) throw new InvalidQueryError('sessionId is required');
  const limit = parseLimit(params.get('limit'), DEFAULT_TRANSCRIPT_LIMIT, MAX_TRANSCRIPT_LIMIT);

  const session = getSession(sessionId);
  if (!session) {
    return {
      session: null,
      items: [],
      skipped: { encryptedReasoning: 0 },
      files: [],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
  }

  const dirFor = options.sessionDirFor ?? sessionDir;
  let transcript: SessionTranscript;
  try {
    transcript = readSessionTranscript(dirFor(session.agent_group_id, session.id), {
      limit,
      cursor: trimOrUndefined(params.get('cursor')),
    });
  } catch (err) {
    if (err instanceof TranscriptCursorError) throw new InvalidQueryError(err.message);
    throw err;
  }
  return { session: { id: session.id, agentGroupId: session.agent_group_id }, ...transcript };
}

const DEFAULT_LOGS_WINDOW_MS = 30_000;
const MAX_LOGS_WINDOW_MS = 600_000;

export type SessionLogsResponse = Wire.SessionLogsResponse<ProductFailure>;

export function querySessionLogs(
  sessionId: string,
  params: URLSearchParams,
  options: { logDir?: string } = {},
): SessionLogsResponse {
  if (!sessionId) throw new InvalidQueryError('sessionId is required');
  const limit = parseLimit(params.get('limit'), DEFAULT_LOGS_LIMIT, MAX_LOGS_LIMIT);

  const session = getSession(sessionId);
  if (!session) return { session: null, lines: [], readErrors: [] };

  const aroundParam = params.get('around');
  let around: number | undefined;
  let windowMs: number | undefined;
  if (aroundParam) {
    around = Date.parse(aroundParam);
    if (!Number.isFinite(around)) throw new InvalidQueryError("'around' must be an ISO timestamp");
    const windowParam = params.get('windowMs');
    windowMs = windowParam === null ? DEFAULT_LOGS_WINDOW_MS : Number(windowParam);
    if (!Number.isInteger(windowMs) || windowMs < 0 || windowMs > MAX_LOGS_WINDOW_MS)
      throw new InvalidQueryError(`'windowMs' must be an integer from 0 to ${MAX_LOGS_WINDOW_MS}`);
  }

  const result = readSessionLogs(sessionId, { limit, logDir: options.logDir, around, windowMs });
  return { session: { id: session.id, agentGroupId: session.agent_group_id }, ...result };
}

export interface TaskSeriesResponse {
  runs: TaskSeriesRun[];
  hasMore: boolean;
  readErrors: Array<{ sessionId: string; message: string }>;
}

export interface TaskSeriesOptions {
  inboundPathFor?: (agentGroupId: string, sessionId: string) => string;
}

export function queryRuntimeBoardTaskSeries(
  params: URLSearchParams,
  options: TaskSeriesOptions = {},
): TaskSeriesResponse {
  const seriesId = trimOrUndefined(params.get('seriesId'));
  if (!seriesId) throw new InvalidQueryError("'seriesId' query param is required");
  const limit = parseLimit(params.get('limit'), DEFAULT_TASKS_LIMIT, MAX_TASKS_LIMIT);

  const sessions = getAllSessions();
  const agentGroupsById = new Map(getAllAgentGroups().map((g) => [g.id, g]));
  const runs: TaskRow[] = [];
  const readErrors: TaskSeriesResponse['readErrors'] = [];
  const inboundPathFor = options.inboundPathFor ?? inboundDbPath;
  for (const session of sessions) {
    const ag = agentGroupsById.get(session.agent_group_id);
    if (!ag) continue;
    const dbPath = inboundPathFor(ag.id, session.id);
    if (!fs.existsSync(dbPath)) continue;
    try {
      const inDb = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const rows = inDb
          .prepare(
            `SELECT id, series_id, status, timestamp, process_after, recurrence, tries, content
             FROM messages_in
             WHERE kind = 'task' AND series_id = ?
             ORDER BY timestamp DESC, rowid DESC
             LIMIT ${limit + 1}`,
          )
          .all(seriesId) as TaskRow[];
        runs.push(...rows);
      } finally {
        inDb.close();
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        const message = err instanceof Error ? err.message : String(err);
        readErrors.push({ sessionId: session.id, message });
        // eslint-disable-next-line no-console
        console.warn('[runtime-board] task-series read failed', { sessionId: session.id, err: message });
      }
    }
  }

  runs.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const selected = runs.slice(0, limit);
  const taskIds = selected.map((run) => run.id);
  const submissions = getNmemAuditSubmissionSummariesByTaskIds(taskIds);
  const reports = getNmemAuditReportSummariesByTaskIds(taskIds);

  const enriched = selected.map((run): TaskSeriesRun => {
    const submission = submissions.get(run.id);
    const report = reports.get(run.id);
    const auditSubmissionError = submission
      ? (submission.latest.validationErrors[0] ??
        submission.latest.containerValidationErrors[0] ??
        submission.latest.errorCode)
      : null;
    const primaryIssue = auditSubmissionError ?? report?.primaryFindingTitle ?? null;
    return {
      ...run,
      audit_submission_status: submission?.latest.status ?? null,
      audit_submission_count: submission?.count ?? 0,
      audit_submission_error: auditSubmissionError,
      audit_submission_error_code: submission?.latest.errorCode ?? null,
      audit_outcome: report?.outcome ?? null,
      audit_severity: report?.severity ?? null,
      primary_issue: primaryIssue,
    };
  });
  return { runs: enriched, hasMore: runs.length > limit, readErrors };
}

function parseLimit(raw: string | null, def: number, max: number): number {
  if (raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    throw new InvalidQueryError(`'limit' must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return Math.min(n, max);
}

function parseSeverities(raw: string | null): RuntimeEventSeverity[] | undefined {
  const parts = parseCsv(raw);
  if (!parts) return undefined;
  const bad = parts.find((p) => !ALL_SEVERITIES.includes(p as RuntimeEventSeverity));
  if (bad) throw new InvalidQueryError(`'severities' contains unknown value: ${bad}`);
  return parts as RuntimeEventSeverity[];
}

function parseSince(raw: string | null): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (Number.isNaN(Date.parse(raw))) {
    throw new InvalidQueryError(`'since' must be an ISO 8601 timestamp (got ${JSON.stringify(raw)})`);
  }
  return raw;
}

function parseCsv(raw: string | null): string[] | undefined {
  if (raw === null || raw === '') return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function trimOrUndefined(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const t = raw.trim();
  return t === '' ? undefined : t;
}

export { getRuntimeEventsForCausation };
