import { createHash } from 'node:crypto';
import fs from 'node:fs';

import Database from 'better-sqlite3';

import type {
  HostAgentCapabilities,
  HostContainerCapabilities,
  SuggestedJobStore,
  HostExtensionCapabilities,
  InboundMessageStatus,
  LogicalChannelInboundInput,
  HostMessageCapabilities,
  ProposeSuggestedJobInput,
  ReviseTaskGuard,
  RunTaskRequest,
  SessionDestination,
  SessionSelector,
  TaskListFilter,
  TaskRow,
  TaskUpdate,
} from '../contracts/host-capabilities.js';
import { getDb, hasTable } from '../db/connection.js';
import {
  chatTurnsOf,
  inboundTurnOf,
  processingClaimIdsOf,
  processingTasksOf,
  replyCountOf,
  repliesOf,
  proactiveSendsSinceOf,
} from './session-queries.js';
import { getMessagingGroup } from '../db/messaging-groups.js';
import {
  cancelDelivery,
  getCompletedDeliveryIds,
  getInboundSourceSessionId,
  getMostRecentPeerSourceSessionId,
} from '../db/session-db.js';
import { getSession, updateSession } from '../db/sessions.js';
import { pinnedSessionRuntime } from '../groups-host/group-config.js';
import { initGroupFilesystem } from '../groups-host/group-init.js';
import { ensureUserDm } from '../../core/permissions/user-dm.js';
import { cancelTask, insertTask, pauseTask, resumeTask, updateTask } from '../../core/scheduling/db.js';
import {
  inboundDbPath,
  outboundDbPath,
  openInboundDb,
  readHostOutboundPending,
  replaceSessionDestinations,
  resolveAuditorRunSession,
  resolveBackendSession,
  resolveLogicalChannelSession,
  sessionDir,
  writeHostOutboxFile,
  writeOutboundDirect,
  writeSessionMessage,
  writeSessionRouting,
} from '../../core/session/session-manager.js';

export interface HostCapabilityDependencies {
  stop?: (sessionId: string, reason: string) => void;
  wake?: (sessionId: string, messageId?: string) => Promise<boolean>;
  boardSignal?: (type: `${string}-dirty`) => void;
  renderer?: Pick<HostExtensionCapabilities['render'], 'rasterize'>;
  containers?: HostContainerCapabilities;
  models?: HostExtensionCapabilities['models'];
  logicalChannelInbound?: HostExtensionCapabilities['logicalChannels']['injectInbound'];
  editReplyMarkup?: HostExtensionCapabilities['messages']['editReplyMarkup'];
  suggestedJobs?: SuggestedJobStore | null;
}

function unavailable(capability: string): never {
  throw new Error(`Host capability ${capability} is not configured`);
}

export function extractUserIdFromContent(content: string): string {
  try {
    const envelope = JSON.parse(content) as Record<string, unknown>;
    const sender = envelope.sender as Record<string, unknown> | undefined;
    if (sender && typeof sender.user_id === 'string' && sender.user_id) return sender.user_id;
    if (typeof envelope.userId === 'string') return envelope.userId;
    return '';
  } catch {
    return '';
  }
}

function withReadonlyInbound<T>(agentGroupId: string, sessionId: string, work: (db: Database.Database) => T): T | null {
  const dbPath = inboundDbPath(agentGroupId, sessionId);
  if (!fs.existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function withReadonlySessionDbs<T>(
  agentGroupId: string,
  sessionId: string,
  work: (inbound: Database.Database | null, outbound: Database.Database | null) => T,
): T {
  const open = (dbPath: string) =>
    fs.existsSync(dbPath) ? new Database(dbPath, { readonly: true, fileMustExist: true }) : null;
  const inbound = open(inboundDbPath(agentGroupId, sessionId));
  try {
    const outbound = open(outboundDbPath(agentGroupId, sessionId));
    try {
      return work(inbound, outbound);
    } finally {
      outbound?.close();
    }
  } finally {
    inbound?.close();
  }
}

function inboundStatusOf(stored: string | undefined): InboundMessageStatus['status'] {
  if (stored === undefined) return 'missing';
  if (stored === 'completed' || stored === 'failed' || stored === 'processing') return stored;
  return 'pending';
}

function withInbound<T>(agentGroupId: string, sessionId: string, work: (db: Database.Database) => T): T {
  const db = openInboundDb(agentGroupId, sessionId);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function ensureDmDestination(agentGroupId: string, messagingGroupId: string, prefix: string): void {
  if (!hasTable(getDb(), 'agent_destinations')) return;
  const existing = getDb()
    .prepare(
      `SELECT 1 FROM agent_destinations
        WHERE agent_group_id = ? AND target_type = 'channel' AND target_id = ? LIMIT 1`,
    )
    .get(agentGroupId, messagingGroupId);
  if (existing) return;
  const suffix = createHash('sha256').update(messagingGroupId).digest('hex').slice(0, 10);
  getDb()
    .prepare(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, ?, 'channel', ?, ?)`,
    )
    .run(agentGroupId, `${prefix}-${suffix}`, messagingGroupId, new Date().toISOString());
}

function resolveSession(agentGroupId: string, selector: SessionSelector): { sessionId: string; created: boolean } {
  switch (selector.kind) {
    case 'session':
      return { sessionId: selector.sessionId, created: false };
    case 'backend': {
      const { session, created } = resolveBackendSession(agentGroupId);
      return { sessionId: session.id, created };
    }
    case 'isolated-run': {
      const { session, created } = resolveAuditorRunSession(agentGroupId, selector.runKey);
      return { sessionId: session.id, created };
    }
    case 'logical-channel': {
      const { session, created } = resolveLogicalChannelSession(
        agentGroupId,
        selector.logicalChannelId,
        selector.messagingGroupId,
        selector.threadId,
      );
      return { sessionId: session.id, created };
    }
  }
}

function taskContent(request: RunTaskRequest): string {
  return JSON.stringify({
    prompt: request.prompt,
    script: request.script ?? null,
    ...(request.suppressResultText ? { suppress_result_text: true } : {}),
    ...(request.extraContent ?? {}),
  });
}

function isDuplicate(db: Database.Database, request: RunTaskRequest): boolean {
  if (request.dedupe === 'none') return false;
  if (request.dedupe === 'task-id') {
    return db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(request.id) !== undefined;
  }
  return (
    db
      .prepare(
        `SELECT 1 AS found
           FROM messages_in
          WHERE kind = 'task'
            AND (
              (series_id = ? AND status IN ('pending', 'paused', 'processing'))
              OR id = ?
            )
          LIMIT 1`,
      )
      .get(request.id, request.id) !== undefined
  );
}

function existingTaskId(db: Database.Database, request: RunTaskRequest): string {
  if (db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(request.id) !== undefined) return request.id;
  const live = db
    .prepare(
      `SELECT id FROM messages_in
        WHERE kind = 'task' AND series_id = ? AND status IN ('pending', 'paused', 'processing')
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(request.id) as { id: string } | undefined;
  return live?.id ?? request.id;
}

function statusClause(statuses: readonly string[] | undefined, params: unknown[]): string {
  if (!statuses || statuses.length === 0) return '';
  params.push(...statuses);
  return ` AND status IN (${statuses.map(() => '?').join(', ')})`;
}

function listTasks(db: Database.Database, filter: TaskListFilter): TaskRow[] {
  const params: unknown[] = [];
  let sql = `SELECT id, series_id, status, recurrence, content FROM messages_in WHERE kind = 'task'`;
  if (filter.seriesOrId !== undefined) {
    sql += ' AND (id = ? OR series_id = ?)';
    params.push(filter.seriesOrId, filter.seriesOrId);
  }
  if (filter.recurrence !== undefined) {
    sql += ' AND recurrence = ?';
    params.push(filter.recurrence);
  }
  if (filter.hasSeries) sql += ' AND series_id IS NOT NULL';
  sql += statusClause(filter.statuses, params);
  sql += ' ORDER BY seq ASC';
  return (
    db.prepare(sql).all(...params) as Array<{
      id: string;
      series_id: string | null;
      status: string;
      recurrence: string | null;
      content: string;
    }>
  ).map((row) => ({
    id: row.id,
    seriesId: row.series_id,
    status: row.status,
    recurrence: row.recurrence,
    content: row.content,
  }));
}

function reviseTask(db: Database.Database, taskId: string, content: string, guard: ReviseTaskGuard = {}): boolean {
  const params: unknown[] = [content, taskId];
  let sql = `UPDATE messages_in SET content = ? WHERE id = ? AND kind = 'task'`;
  sql += statusClause(guard.statuses, params);
  if (guard.expectedContent !== undefined) {
    sql += ' AND content = ?';
    params.push(guard.expectedContent);
  }
  return db.prepare(sql).run(...params).changes > 0;
}

export function createHostCapabilities(deps: HostCapabilityDependencies = {}): HostExtensionCapabilities {
  const agent: HostAgentCapabilities = {
    runTask(agentGroupId: string, request: RunTaskRequest) {
      const { sessionId } = resolveSession(agentGroupId, request.session);
      if (request.pinRuntime) {
        updateSession(sessionId, { runtime_route_id: request.pinRuntime.runtimeRouteId });
      }
      const { created, taskId } = withInbound(agentGroupId, sessionId, (db) =>
        db.transaction(() => {
          if (isDuplicate(db, request)) return { created: false, taskId: existingTaskId(db, request) };
          const written = insertTask(db, {
            id: request.id,
            processAfter: request.processAfter,
            recurrence: request.recurrence ?? null,
            platformId: request.route?.platformId ?? null,
            channelType: request.route?.channelType ?? null,
            threadId: request.route?.threadId ?? null,
            content: taskContent(request),
          });
          return { created: written, taskId: written ? request.id : existingTaskId(db, request) };
        })(),
      );
      return { sessionId, taskId, created };
    },
    stopTask(agentGroupId: string, sessionId: string, taskId: string) {
      const session = getSession(sessionId);
      if (!session || session.agent_group_id !== agentGroupId || !session.thread_id?.startsWith('auditor:'))
        throw new Error('Task session ownership mismatch');
      if (!deps.stop) throw new Error('Container stop capability is unavailable');
      withInbound(agentGroupId, sessionId, (db) => {
        db.prepare(
          "UPDATE messages_in SET status='failed',recurrence=NULL WHERE id=? AND status IN ('pending','paused','processing')",
        ).run(taskId);
      });
      updateSession(sessionId, { status: 'closed' });
      deps.stop(sessionId, 'isolated task stopped');
    },
    cancelTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string) {
      return withInbound(agentGroupId, sessionId, (db) => cancelTask(db, taskIdOrSeries));
    },
    pauseTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string) {
      return withInbound(agentGroupId, sessionId, (db) => pauseTask(db, taskIdOrSeries));
    },
    resumeTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string) {
      return withInbound(agentGroupId, sessionId, (db) => resumeTask(db, taskIdOrSeries));
    },
    updateTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string, update: TaskUpdate) {
      return withInbound(agentGroupId, sessionId, (db) => updateTask(db, taskIdOrSeries, update));
    },
    retireTaskSeries(agentGroupId: string, sessionId: string, seriesId: string) {
      return withInbound(
        agentGroupId,
        sessionId,
        (db) =>
          db
            .prepare(
              `UPDATE messages_in
                    SET status = CASE WHEN status IN ('pending', 'paused') THEN 'completed' ELSE status END,
                        recurrence = NULL
                  WHERE kind = 'task'
                    AND series_id = ?`,
            )
            .run(seriesId).changes,
      );
    },
    retireSeriesOutsideBackend(agentGroupId: string, seriesId: string) {
      const strays = getDb()
        .prepare(
          `SELECT id FROM sessions
            WHERE agent_group_id = ?
              AND status = 'active'
              AND (thread_id IS NOT NULL OR messaging_group_id IS NOT NULL OR logical_channel_id IS NOT NULL)`,
        )
        .all(agentGroupId) as Array<{ id: string }>;
      let changed = 0;
      for (const { id } of strays) {
        if (!fs.existsSync(inboundDbPath(agentGroupId, id))) continue;
        changed += agent.retireTaskSeries(agentGroupId, id, seriesId);
      }
      return changed;
    },
    reviseTask(agentGroupId: string, sessionId: string, taskId: string, content: string, guard?: ReviseTaskGuard) {
      return withInbound(agentGroupId, sessionId, (db) => reviseTask(db, taskId, content, guard));
    },
    initGroupFolder(group) {
      initGroupFilesystem(group);
    },
    async notify(agentGroupId, sessionId, message, options) {
      const created = writeSessionMessage(agentGroupId, sessionId, {
        id: message.id,
        kind: message.kind,
        timestamp: new Date().toISOString(),
        platformId: message.route?.platformId ?? null,
        channelType: message.route?.channelType ?? null,
        threadId: message.route?.threadId ?? null,
        content: message.content,
        processAfter: options?.processAfter ?? null,
        ...(message.sourceSessionId ? { sourceSessionId: message.sourceSessionId } : {}),
        ...(message.authenticatedActorUserId ? { authenticatedActorUserId: message.authenticatedActorUserId } : {}),
        ...(options?.trigger === false ? { trigger: 0 as const } : {}),
      });
      if (!created) return { messageId: message.id, created };
      options?.onWritten?.();
      if (options?.wake === false || options?.processAfter || options?.trigger === false)
        return { messageId: message.id, created };
      if (!deps.wake) throw new Error('Host capability wake is not configured');
      await deps.wake(sessionId, message.id);
      return { messageId: message.id, created };
    },
    async wake(agentGroupId, sessionId, messageId) {
      const session = getSession(sessionId);
      if (!session || session.agent_group_id !== agentGroupId) throw new Error('Task session ownership mismatch');
      if (!deps.wake) throw new Error('Host capability wake is not configured');
      return deps.wake(sessionId, messageId);
    },
    settlePendingMessages(agentGroupId, sessionId, filter) {
      return withInbound(
        agentGroupId,
        sessionId,
        (db) =>
          db
            .prepare(
              `UPDATE messages_in SET status = 'completed'
                WHERE status = 'pending' AND id <> ?
                  AND json_valid(content) AND json_extract(content, '$.type') = ?`,
            )
            .run(filter.exceptMessageId ?? '', filter.contentType).changes,
      );
    },
  };
  const messages: HostMessageCapabilities = {
    send(agentGroupId, sessionId, message) {
      if (messages.queued(agentGroupId, sessionId, message.id)) return { messageId: message.id, created: false };
      const { files, ...row } = message;
      for (const file of files ?? []) writeHostOutboxFile(agentGroupId, sessionId, row.id, file.filename, file.data);
      writeOutboundDirect(agentGroupId, sessionId, row);
      return { messageId: message.id, created: true };
    },
    queued(agentGroupId, sessionId, messageId) {
      if (readHostOutboundPending(agentGroupId, sessionId).some((entry) => entry.message.id === messageId)) return true;
      return withInbound(agentGroupId, sessionId, (db) => getCompletedDeliveryIds(db).has(messageId));
    },
    async userDmRoute(agentGroupId, userId, destinationPrefix) {
      const dm = await ensureUserDm(userId, { privacySafeLogs: true });
      if (!dm) return null;
      ensureDmDestination(agentGroupId, dm.id, destinationPrefix);
      return { platformId: dm.platform_id, channelType: dm.channel_type, threadId: null };
    },
    receipt(agentGroupId, sessionId, messageIds) {
      if (messageIds.length === 0) return [];
      return withInbound(agentGroupId, sessionId, (db) =>
        (
          db
            .prepare(
              `SELECT message_out_id, platform_message_id, status, delivered_at FROM delivered WHERE message_out_id IN (${messageIds
                .map(() => '?')
                .join(', ')})`,
            )
            .all(...messageIds) as Array<{
            message_out_id: string;
            platform_message_id: string | null;
            status: string;
            delivered_at: string | null;
          }>
        ).map((row) => ({
          messageId: row.message_out_id,
          platformMessageId: row.platform_message_id,
          status: row.status,
          deliveredAt: row.delivered_at,
        })),
      );
    },
    async editReplyMarkup(route, platformMessageId, markup) {
      return deps.editReplyMarkup ? deps.editReplyMarkup(route, platformMessageId, markup) : 'unsupported';
    },
    cancel(agentGroupId, sessionId, messageId, reason) {
      return withInbound(agentGroupId, sessionId, (db) => {
        const receipt = db.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(messageId) as
          { status: string } | undefined;
        if (receipt?.status === 'delivered') return 'already-delivered' as const;
        cancelDelivery(db, messageId, reason);
        return 'cancelled' as const;
      });
    },
  };
  const suggestedJobStore = (): SuggestedJobStore => deps.suggestedJobs ?? unavailable('suggested jobs');
  const containers: HostContainerCapabilities = {
    buildGroupImage: (agentGroupId) => (deps.containers ?? unavailable('containers')).buildGroupImage(agentGroupId),
    restartGroup: (agentGroupId, reason, wakeMessage) =>
      (deps.containers ?? unavailable('containers')).restartGroup(agentGroupId, reason, wakeMessage),
    restartSession: (agentGroupId, sessionId, reason, wakeMessage) =>
      (deps.containers ?? unavailable('containers')).restartSession(agentGroupId, sessionId, reason, wakeMessage),
  };
  return Object.freeze({
    containers: Object.freeze(containers),
    board: Object.freeze({
      markDirty(view: string) {
        if (!deps.boardSignal) throw new Error('Host capability board signal is not configured');
        deps.boardSignal(`${view}-dirty`);
      },
    }),
    render: Object.freeze({
      rasterize(...args: Parameters<HostExtensionCapabilities['render']['rasterize']>) {
        if (!deps.renderer) return Promise.reject(new Error('Host capability renderer is not configured'));
        return deps.renderer.rasterize(...args);
      },
    }),
    models: Object.freeze({
      structuredTurn(...args: Parameters<HostExtensionCapabilities['models']['structuredTurn']>) {
        if (!deps.models) return Promise.reject(new Error('Host capability models is not configured'));
        return deps.models.structuredTurn(...args);
      },
    }),
    agent: Object.freeze(agent),
    messages: Object.freeze(messages),
    logicalChannels: Object.freeze({
      injectInbound(input: LogicalChannelInboundInput) {
        if (!deps.logicalChannelInbound) return unavailable('logical channel inbound');
        return deps.logicalChannelInbound(input);
      },
    }),
    sessions: Object.freeze({
      resolve: resolveSession,
      refreshRouting(agentGroupId: string, sessionId: string) {
        writeSessionRouting(agentGroupId, sessionId);
      },
      proposeSuggestedJob(agentGroupId: string, sessionId: string, input: ProposeSuggestedJobInput) {
        const store = suggestedJobStore();
        return withInbound(agentGroupId, sessionId, (db) => store.propose(db, input));
      },
      acceptSuggestedJob(
        agentGroupId: string,
        sessionId: string,
        suggestionId: string,
        task: { readonly taskId: string; readonly processAfter: string },
      ) {
        const store = suggestedJobStore();
        return withInbound(agentGroupId, sessionId, (db) =>
          db.transaction(() => store.accept(db, suggestionId, task, (row) => insertTask(db, row)))(),
        );
      },
      dismissSuggestedJob(agentGroupId: string, sessionId: string, suggestionId: string) {
        const store = suggestedJobStore();
        return withInbound(agentGroupId, sessionId, (db) => store.dismiss(db, suggestionId));
      },
      replaceDestinations(agentGroupId: string, sessionId: string, destinations: readonly SessionDestination[]) {
        return replaceSessionDestinations(agentGroupId, sessionId, destinations);
      },
      query: Object.freeze({
        listTasks(agentGroupId: string, sessionId: string, filter: TaskListFilter) {
          return withInbound(agentGroupId, sessionId, (db) => listTasks(db, filter));
        },
        firstLiveTaskInRuns(agentGroupId: string, runKeyPrefix: string, taskIdPrefix: string) {
          const sessions = getDb()
            .prepare(
              `SELECT id, agent_group_id, runtime_route_id
                 FROM sessions
                WHERE agent_group_id = ?
                  AND status = 'active'
                  AND thread_id LIKE ?
                ORDER BY created_at ASC`,
            )
            .all(agentGroupId, `auditor:${runKeyPrefix}%`) as Array<{
            id: string;
            agent_group_id: string;
            runtime_route_id: string | null;
          }>;
          for (const session of sessions) {
            const dbPath = inboundDbPath(agentGroupId, session.id);
            if (!fs.existsSync(dbPath)) continue;
            const db = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
              const task = db
                .prepare(
                  `SELECT id, status
                     FROM messages_in
                    WHERE kind = 'task'
                      AND id LIKE ?
                      AND status IN ('pending', 'paused', 'processing')
                    ORDER BY seq ASC
                    LIMIT 1`,
                )
                .get(`${taskIdPrefix}%`) as { id: string; status: 'pending' | 'paused' | 'processing' } | undefined;
              if (task)
                return {
                  sessionId: session.id,
                  taskId: task.id,
                  status: task.status,
                  provider: pinnedSessionRuntime(session),
                };
            } finally {
              db.close();
            }
          }
          return null;
        },
        latestSenderUserId(agentGroupId: string, sessionId: string) {
          return (
            withReadonlyInbound(agentGroupId, sessionId, (db) => {
              const rows = db.prepare('SELECT content FROM messages_in ORDER BY rowid DESC LIMIT 50').all() as {
                content: string;
              }[];
              return rows.map((row) => extractUserIdFromContent(row.content)).find((userId) => userId !== '');
            }) ?? ''
          );
        },
        replyRoute(agentGroupId: string, sessionId: string) {
          const session = getSession(sessionId);
          if (!session || session.agent_group_id !== agentGroupId) return null;
          const group = session.messaging_group_id ? getMessagingGroup(session.messaging_group_id) : undefined;
          return {
            status: session.status,
            route: group
              ? { platformId: group.platform_id, channelType: group.channel_type, threadId: session.thread_id }
              : null,
          };
        },
        inboundStatus(agentGroupId: string, sessionId: string, messageIds: readonly string[]) {
          if (messageIds.length === 0) return [];
          const stored =
            withReadonlyInbound(agentGroupId, sessionId, (db) => {
              const rows = db
                .prepare(`SELECT id, status FROM messages_in WHERE id IN (${messageIds.map(() => '?').join(', ')})`)
                .all(...messageIds) as { id: string; status: string | null }[];
              return new Map(rows.map((row) => [row.id, row.status ?? 'pending']));
            }) ?? new Map<string, string>();
          return messageIds.map((messageId) => ({ messageId, status: inboundStatusOf(stored.get(messageId)) }));
        },
        peerOriginSession(agentGroupId: string, sessionId: string, inReplyTo: string | null, peerAgentGroupId: string) {
          return withInbound(agentGroupId, sessionId, (db) => {
            const replied = inReplyTo ? getInboundSourceSessionId(db, inReplyTo) : null;
            return replied ?? getMostRecentPeerSourceSessionId(db, peerAgentGroupId);
          });
        },
        recentChatContents(agentGroupId: string, sessionId: string, limit: number) {
          return (
            withReadonlyInbound(agentGroupId, sessionId, (db) =>
              (
                db
                  .prepare(
                    `SELECT content FROM messages_in WHERE kind IN ('chat', 'chat-sdk') ORDER BY seq DESC LIMIT ?`,
                  )
                  .all(limit) as Array<{ content: string }>
              ).map((row) => row.content),
            ) ?? []
          );
        },
        suggestedJob(agentGroupId: string, sessionId: string, suggestionId: string) {
          const store = suggestedJobStore();
          return withInbound(agentGroupId, sessionId, (db) => store.get(db, suggestionId) ?? null);
        },
        chatTurns(agentGroupId: string, sessionId: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, chatTurnsOf);
        },
        processingTasks(agentGroupId: string, sessionId: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, (inbound, outbound) =>
            inbound && outbound ? processingTasksOf(inbound, outbound) : [],
          );
        },
        processingClaimIds(agentGroupId: string, sessionId: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, (_inbound, outbound) =>
            outbound ? processingClaimIdsOf(outbound) : [],
          );
        },
        replyCount(agentGroupId: string, sessionId: string, inReplyTo: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, (_inbound, outbound) =>
            outbound ? replyCountOf(outbound, inReplyTo) : 0,
          );
        },
        replies(agentGroupId: string, sessionId: string, inReplyTo: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, (_inbound, outbound) =>
            outbound ? repliesOf(outbound, inReplyTo) : [],
          );
        },
        proactiveSendsSince(agentGroupId: string, sessionId: string, sinceIso: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, (inbound, outbound) =>
            proactiveSendsSinceOf(inbound, outbound, sinceIso),
          );
        },
        inboundTurn(agentGroupId: string, sessionId: string, messageId: string) {
          return withReadonlySessionDbs(agentGroupId, sessionId, (inbound) =>
            inbound ? inboundTurnOf(inbound, messageId) : null,
          );
        },
      }),
    }),
    state: Object.freeze({
      dir(agentGroupId: string, key: string) {
        return sessionDir(agentGroupId, key);
      },
    }),
  });
}

export function sessionWake(
  requestWake: (
    session: NonNullable<ReturnType<typeof getSession>>,
    reason: 'notify',
    request: { messageId?: string },
  ) => Promise<boolean>,
) {
  return async (sessionId: string, messageId?: string): Promise<boolean> => {
    const session = getSession(sessionId);
    return session ? requestWake(session, 'notify', messageId ? { messageId } : {}) : false;
  };
}
