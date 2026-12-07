import fs from 'fs';

import { getRuntimeEvents } from './query-events.js';
import { queryUsageKpiRollup } from './usage-ledger.js';
import { getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { getAllLogicalChannels } from '../../shared/db/logical-channels.js';
import { getAllTopicTitles } from '../../shared/db/telegram-topic-titles.js';
import { getAllMessagingGroups } from '../../shared/db/messaging-groups.js';
import { channelTypeOf, sessionNameOf, topicNameOf } from './session-naming.js';
import { getContainerState } from '../../shared/db/session-db.js';
import { getActiveSessions } from '../../shared/db/sessions.js';
import { getNmemAuditReportSummariesByTaskIds } from '../../shared/db/nmem-audit-reports.js';
import { getLatestNmemAuditSubmissionsByTaskIds } from '../../shared/db/nmem-audit-submissions.js';
import { getNmemGovernanceCasesByTaskIds, type NmemGovernanceCaseView } from '../../shared/db/nmem-governance-cases.js';
import { getActiveContainerIncarnation } from '../container/container-runner.js';
import { heartbeatPath, inboundDbPath, outboundDbPath } from '../session/session-manager.js';
import { readHeartbeatSnapshot } from '../session/session-heartbeat.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { isLegitimateDbMissing, isLegitimateFileMissing } from '../../shared/util/legitimate-missing.js';
import { isJsonObject, safeJsonParse } from '../../shared/util/safe-json.js';
import { SessionReadCache, type ExpiringRead } from './session-read-cache.js';
import type {
  AgentGroupView,
  Edge,
  EventView,
  ReadError,
  RuntimeBoardShellSnapshot,
  RuntimeBoardSnapshotV2,
  RuntimeBoardSummary,
  RuntimeBoardUsage,
  RuntimeLane,
  ShellTaskRef,
  SessionHealthCounts,
  SessionHealthStatus,
  SessionView,
  TaskView,
} from './types-v2.js';
import type { RuntimeEventSeverity } from '../../shared/contracts/shared/runtime-event-kinds.js';
import { parseRuntimeTaskStatus } from '../../shared/contracts/shared/runtime-task-status.js';
import Database from 'better-sqlite3';

const TASKS_PER_SESSION_LIMIT = 200;
const EVENTS_WINDOW_LIMIT = 200;
const DEFAULT_STALE_HEARTBEAT_MS = 2 * 60 * 1000;
const DORMANT_MS = 24 * 60 * 60 * 1000;
const RECENT_FAILURE_MS = 24 * 60 * 60 * 1000;

const sessionReads = new SessionReadCache();

export function _resetSessionReadsForTests(): void {
  sessionReads.clear();
}

export interface CollectRuntimeBoardSnapshotV2Options {
  now?: Date;
  sessions?: Session[];
  agentGroups?: AgentGroup[];
  staleHeartbeatMs?: number;
  loadEvents?: () => EventView[];
  loadUsage?: () => RuntimeBoardUsage;
  includeArchivedGroups?: boolean;
  loadNmemGovernanceCases?: (
    taskIds: string[],
  ) => Map<string, Pick<NmemGovernanceCaseView, 'reviewStatus' | 'executionStatus'>>;
  inboundPathFor?: (session: Session) => string;
  outboundPathFor?: (session: Session) => string;
  heartbeatPathFor?: (session: Session) => string;
  getIncarnationIdFor?: (session: Session) => string | null;
}

export function collectRuntimeBoardSnapshotV2(
  options: CollectRuntimeBoardSnapshotV2Options = {},
): RuntimeBoardSnapshotV2 {
  const now = options.now ?? new Date();
  const sessions = options.sessions ?? getActiveSessions();
  const agentGroupsById = new Map((options.agentGroups ?? getAllAgentGroups()).map((g) => [g.id, g]));
  const logicalChannelsById = safeLogicalChannelsById();
  const topicTitlesByThread = safeTopicTitles();
  const messagingChannelTypes = safeMessagingChannelTypes();
  const inboundPathFor = options.inboundPathFor ?? ((s: Session) => inboundDbPath(s.agent_group_id, s.id));
  const outboundPathFor = options.outboundPathFor ?? ((s: Session) => outboundDbPath(s.agent_group_id, s.id));
  const heartbeatPathFor = options.heartbeatPathFor ?? ((s: Session) => heartbeatPath(s.agent_group_id, s.id));
  const getIncarnationIdFor = options.getIncarnationIdFor ?? ((s: Session) => getActiveContainerIncarnation(s.id));
  const staleHeartbeatMs = options.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS;

  const readErrors: ReadError[] = [];

  const eventsLoaded = options.loadEvents ? options.loadEvents() : loadEvents(EVENTS_WINDOW_LIMIT);
  const taskErrorByMessageId = buildTaskErrorMap(eventsLoaded);

  const tasks: TaskView[] = [];
  const sessionViews: SessionView[] = [];

  for (const session of sessions) {
    const ag = agentGroupsById.get(session.agent_group_id);
    const agentName = ag?.name ?? session.agent_group_id;

    let taskRows: TaskRow[] = [];
    let inboundHealth: InboundHealth = emptyInboundHealth();
    try {
      const inboundPath = inboundPathFor(session);
      const inbound = sessionReads.read('inbound', inboundPath, now.getTime(), () =>
        readInboundSnapshot(inboundPath, now),
      );
      taskRows = inbound.tasks;
      inboundHealth = inbound.health;
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({
          sessionId: session.id,
          source: 'inbound',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const processingByMessageId = new Map<string, string>();
    let currentTool: SessionView['currentTool'] | undefined;
    try {
      const outboundPath = outboundPathFor(session);
      const outbound = sessionReads.read('outbound', outboundPath, now.getTime(), () =>
        readOutboundSnapshot(outboundPath),
      );
      for (const row of outbound.processing) processingByMessageId.set(row.message_id, row.status_changed);
      currentTool = outbound.currentTool;
      if (outbound.containerStateError) {
        readErrors.push({ sessionId: session.id, source: 'outbound', message: outbound.containerStateError });
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({
          sessionId: session.id,
          source: 'outbound',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const heartbeatView = readHeartbeatView(
      heartbeatPathFor(session),
      getIncarnationIdFor(session),
      now,
      staleHeartbeatMs,
    );
    if (heartbeatView.readErr) {
      readErrors.push({
        sessionId: session.id,
        source: 'heartbeat',
        message: heartbeatView.readErr,
      });
    }

    const health: SessionHealthCounts = {
      pendingDue: inboundHealth.pendingDue,
      pendingFuture: inboundHealth.pendingFuture,
      processing: processingByMessageId.size,
      retrying: inboundHealth.retrying,
      failed: inboundHealth.failed,
    };
    const healthStatus = deriveHealthStatus(session, health, heartbeatView.heartbeat, now);
    sessionViews.push({
      id: session.id,
      agentGroupId: session.agent_group_id,
      displayName: resolveDisplayName(session, logicalChannelsById, topicTitlesByThread, agentName),
      sessionName: sessionNameOf(
        session,
        session.logical_channel_id ? logicalChannelsById.get(session.logical_channel_id)?.name : undefined,
        agentName,
      ),
      topicName: topicNameOf(session, (threadId) => topicTitlesByThread.get(threadId)),
      channelType: channelTypeOf(
        session,
        session.messaging_group_id ? messagingChannelTypes.get(session.messaging_group_id) : undefined,
      ),
      containerStatus: session.container_status,
      lastActive: session.last_active,
      healthStatus,
      health,
      lastError: inboundHealth.lastError,
      heartbeat: heartbeatView.heartbeat,
      currentTool,
    });

    for (const row of taskRows) {
      const processingSince = processingByMessageId.get(row.id) ?? null;
      const lane = laneFor(row, processingByMessageId.has(row.id), now);
      const content = parseTaskContent(row.content, row.series_id);
      tasks.push({
        id: row.id,
        seriesId: row.series_id,
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        agentName,
        lane,
        status: parseRuntimeTaskStatus(row.status),
        rawStatus: row.status,
        processAfter: row.process_after,
        recurrence: row.recurrence,
        tries: row.tries,
        prompt: content.prompt,
        domain: content.domain,
        kind: content.kind,
        displayTitle: content.displayTitle,
        auditReportId: null,
        auditOutcome: null,
        auditSeverity: null,
        auditFindingCount: null,
        auditPrimaryFinding: null,
        auditGovernanceReviewStatus: null,
        auditGovernanceExecutionStatus: null,
        auditSubmissionStatus: null,
        auditSubmissionErrorCode: null,
        auditSubmissionError: null,
        auditSubmissionAt: null,
        processingSince,
        updatedAt: row.timestamp,
        lastError: lane === 'failed' ? (taskErrorByMessageId.get(row.id) ?? null) : null,
      });
    }
  }

  sessionReads.sweep();

  try {
    const taskIds = tasks.map((task) => task.id);
    const reports = getNmemAuditReportSummariesByTaskIds(taskIds);
    const submissions = getLatestNmemAuditSubmissionsByTaskIds(taskIds);
    for (const task of tasks) {
      const report = reports.get(task.id);
      const submission = submissions.get(task.id);
      if (report || submission) {
        task.domain = 'nmem';
        task.kind = 'memory-audit';
        task.displayTitle = task.displayTitle ?? report?.title ?? '每日记忆深度核查';
      }
      task.auditReportId = report?.id ?? null;
      task.auditOutcome = report?.outcome ?? null;
      task.auditSeverity = report?.severity ?? null;
      task.auditFindingCount = report?.findingCount ?? null;
      task.auditPrimaryFinding = report?.primaryFindingTitle ?? null;
      task.auditSubmissionStatus = submission?.status ?? null;
      task.auditSubmissionErrorCode = submission?.errorCode ?? null;
      task.auditSubmissionError = submission?.validationErrors[0] ?? null;
      task.auditSubmissionAt = submission?.receivedAt ?? null;
    }
  } catch {}

  try {
    const taskIds = tasks.map((task) => task.id);
    const governanceCases = options.loadNmemGovernanceCases
      ? options.loadNmemGovernanceCases(taskIds)
      : getNmemGovernanceCasesByTaskIds(taskIds);
    for (const task of tasks) {
      const governanceCase = governanceCases.get(task.id);
      task.auditGovernanceReviewStatus = governanceCase?.reviewStatus ?? null;
      task.auditGovernanceExecutionStatus = governanceCase?.executionStatus ?? null;
    }
  } catch {}

  const includeArchivedGroups = options.includeArchivedGroups ?? false;
  const agentGroupViews: AgentGroupView[] = [];
  const agentGroupsSeen = new Set<string>();
  for (const session of sessions) {
    if (agentGroupsSeen.has(session.agent_group_id)) continue;
    agentGroupsSeen.add(session.agent_group_id);
    const ag = agentGroupsById.get(session.agent_group_id);
    if (!ag) continue;
    const archived = ag.archived_at != null;
    if (archived && !includeArchivedGroups) continue;
    agentGroupViews.push({ id: ag.id, name: ag.name, folder: ag.folder, archived });
  }

  const edges = buildEdges({ events: eventsLoaded, sessions: sessionViews, tasks });

  const summary = buildSummary({
    events: eventsLoaded,
    sessions: sessionViews,
    tasks,
    readErrorsCount: readErrors.length,
  });

  const usage = options.loadUsage ? options.loadUsage() : queryUsageKpiRollup({ nowMs: now.getTime() });

  return {
    generatedAt: now.toISOString(),
    schemaVersion: 2,
    entities: {
      agentGroups: agentGroupViews,
      sessions: sessionViews,
      tasks,
    },
    events: eventsLoaded,
    edges,
    summary,
    usage,
    readErrors,
  };
}

function shortLabelId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function promptPreview(prompt: string): string {
  const line = (prompt.split('\n').find((l) => l.trim()) ?? '').trim();
  return line.length > 48 ? `${line.slice(0, 48)}…` : line;
}

export function toShellSnapshot(snapshot: RuntimeBoardSnapshotV2): RuntimeBoardShellSnapshot {
  const taskLabels: Record<string, string> = {};
  const taskRefs: Record<string, ShellTaskRef> = {};
  for (const task of snapshot.entities.tasks) {
    const preview = promptPreview(task.prompt);
    taskLabels[task.id] = preview || task.agentName || shortLabelId(task.id);
    taskRefs[task.id] = {
      sessionId: task.sessionId,
      agentGroupId: task.agentGroupId,
      seriesId: task.seriesId,
      status: task.status,
      kind: task.kind ?? null,
      labelSource: preview ? 'prompt' : task.agentName ? 'agent' : 'id',
    };
  }
  return {
    generatedAt: snapshot.generatedAt,
    schemaVersion: 2,
    view: 'shell',
    entities: { agentGroups: snapshot.entities.agentGroups, sessions: snapshot.entities.sessions },
    taskLabels,
    taskRefs,
    summary: snapshot.summary,
    usage: snapshot.usage,
    readErrors: snapshot.readErrors,
  };
}

interface TaskRow {
  id: string;
  kind: string;
  timestamp: string;
  status: string;
  process_after: string | null;
  recurrence: string | null;
  series_id: string | null;
  tries: number;
  content: string;
}

interface InboundHealth {
  pendingDue: number;
  pendingFuture: number;
  retrying: number;
  failed: number;
  lastError: string | null;
}

function emptyInboundHealth(): InboundHealth {
  return { pendingDue: 0, pendingFuture: 0, retrying: 0, failed: 0, lastError: null };
}

function readInboundSnapshot(dbPath: string, now: Date): ExpiringRead<{ tasks: TaskRow[]; health: InboundHealth }> {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tasks = db
      .prepare(
        `SELECT id, kind, timestamp, status, process_after, recurrence, series_id, tries, content
         FROM messages_in
         WHERE kind = 'task'
         ORDER BY COALESCE(process_after, timestamp) ASC
         LIMIT ${TASKS_PER_SESSION_LIMIT}`,
      )
      .all() as TaskRow[];

    const nowIso = now.toISOString();
    const pending = db
      .prepare(
        `SELECT
           SUM(CASE WHEN process_after IS NULL OR process_after <= ? THEN 1 ELSE 0 END) AS due,
           SUM(CASE WHEN process_after IS NOT NULL AND process_after > ? THEN 1 ELSE 0 END) AS future
         FROM messages_in
         WHERE status = 'pending'`,
      )
      .get(nowIso, nowIso) as { due: number | null; future: number | null };

    const recentCutoff = new Date(now.getTime() - RECENT_FAILURE_MS).toISOString().slice(0, 19).replace('T', ' ');
    const failureClause = `(status IN ('failed', 'blocked') OR (status = 'cancelled' AND (last_error LIKE 'permanent:%' OR last_error LIKE 'attempts-exceeded:%' OR last_error LIKE 'chronicle-malformed:%' OR last_error LIKE 'chronicle-apply-failed:%' OR last_error LIKE 'record-usage-malformed:%')))`;
    const delivery = db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'retrying' THEN 1 ELSE 0 END) AS retrying,
           SUM(CASE WHEN ${failureClause}
                     AND COALESCE(last_attempt_at, delivered_at) >= ? THEN 1 ELSE 0 END) AS failed
         FROM delivered`,
      )
      .get(recentCutoff) as { retrying: number | null; failed: number | null };

    const lastErrRow = db
      .prepare(
        `SELECT last_error
         FROM delivered
         WHERE last_error IS NOT NULL
           AND (${failureClause} OR status = 'retrying')
           AND COALESCE(last_attempt_at, delivered_at) >= ?
         ORDER BY COALESCE(last_attempt_at, delivered_at) DESC
         LIMIT 1`,
      )
      .get(recentCutoff) as { last_error: string | null } | undefined;

    const nextDue = db
      .prepare(
        `SELECT MIN(process_after) AS at FROM messages_in
         WHERE status = 'pending' AND process_after IS NOT NULL AND process_after > ?`,
      )
      .get(nowIso) as { at: string | null };
    const oldestCounted = db
      .prepare(
        `SELECT MIN(COALESCE(last_attempt_at, delivered_at)) AS at
         FROM delivered
         WHERE (${failureClause} OR status = 'retrying')
           AND COALESCE(last_attempt_at, delivered_at) >= ?`,
      )
      .get(recentCutoff) as { at: string | null };
    const validUntilMs = Math.min(
      nextDue.at === null ? Infinity : sqliteTimeMs(nextDue.at),
      oldestCounted.at === null ? Infinity : sqliteTimeMs(oldestCounted.at) + RECENT_FAILURE_MS,
    );

    return {
      value: {
        tasks,
        health: {
          pendingDue: pending.due ?? 0,
          pendingFuture: pending.future ?? 0,
          retrying: delivery.retrying ?? 0,
          failed: delivery.failed ?? 0,
          lastError: lastErrRow?.last_error ?? null,
        },
      },
      validUntilMs: Number.isNaN(validUntilMs) ? -Infinity : validUntilMs,
    };
  } finally {
    db.close();
  }
}

function sqliteTimeMs(value: string): number {
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(value)) return Date.parse(value);
  return Date.parse(`${value.replace(' ', 'T')}Z`);
}

interface OutboundSnapshot {
  processing: Array<{ message_id: string; status_changed: string }>;
  currentTool: SessionView['currentTool'] | undefined;
  containerStateError: string | null;
}

function readOutboundSnapshot(dbPath: string): ExpiringRead<OutboundSnapshot> {
  const outDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const processing = outDb
      .prepare(
        `SELECT message_id, status_changed
         FROM processing_ack
         WHERE status = 'processing'`,
      )
      .all() as OutboundSnapshot['processing'];
    const csRr = getContainerState(outDb);
    let currentTool: SessionView['currentTool'] | undefined;
    if (!csRr.err && csRr.value && csRr.value.current_tool && csRr.value.tool_started_at) {
      currentTool = {
        tool: csRr.value.current_tool,
        startedAt: csRr.value.tool_started_at,
        declaredTimeoutMs: csRr.value.tool_declared_timeout_ms ?? 0,
      };
    }
    return {
      value: { processing, currentTool, containerStateError: csRr.err ? csRr.err.message : null },
      validUntilMs: Infinity,
    };
  } finally {
    outDb.close();
  }
}

function safeLogicalChannelsById(): Map<string, { name: string }> {
  try {
    return new Map(getAllLogicalChannels().map((c) => [c.id, { name: c.name }]));
  } catch {
    return new Map();
  }
}

function safeMessagingChannelTypes(): Map<string, string> {
  try {
    return new Map(getAllMessagingGroups().map((group) => [group.id, group.channel_type]));
  } catch {
    return new Map();
  }
}

function safeTopicTitles(): Map<string, string> {
  try {
    return getAllTopicTitles();
  } catch {
    return new Map();
  }
}

function buildTaskErrorMap(events: EventView[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const ev of events) {
    if (ev.kind !== 'schedule.task-failed-after-max-retries') continue;
    const messageId = typeof ev.detail.messageId === 'string' ? ev.detail.messageId : null;
    if (!messageId || out.has(messageId)) continue;
    const reason = typeof ev.detail.reason === 'string' ? ev.detail.reason : null;
    out.set(messageId, reason ? `${ev.summary}（${reason}）` : ev.summary);
  }
  return out;
}

function resolveDisplayName(
  session: Session,
  logicalChannelsById: Map<string, { name: string }>,
  topicTitlesByThread: Map<string, string>,
  agentName: string,
): string {
  const captured = session.thread_id ? topicTitlesByThread.get(session.thread_id) : undefined;
  if (captured) return captured;
  if (session.logical_channel_id) {
    const lc = logicalChannelsById.get(session.logical_channel_id);
    if (lc?.name) return lc.name;
  }
  return agentName || session.id.slice(0, 12);
}

function deriveHealthStatus(
  session: Session,
  health: SessionHealthCounts,
  heartbeat: SessionView['heartbeat'],
  now: Date,
): SessionHealthStatus {
  if (health.failed > 0) return 'error';

  const working = heartbeat.exists && !heartbeat.stale;
  if (health.processing > 0 && !working) return 'stuck';
  if (working) return 'running';

  const lastActiveMs = session.last_active ? now.getTime() - new Date(session.last_active).getTime() : null;
  if (lastActiveMs === null || lastActiveMs > DORMANT_MS) return 'dormant';
  return 'idle';
}

function readHeartbeatView(
  filePath: string,
  currentIncarnationId: string | null,
  now: Date,
  staleHeartbeatMs: number,
): { heartbeat: SessionView['heartbeat']; readErr: string | null } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (isLegitimateFileMissing(err)) {
      return { heartbeat: { exists: false, mtime: null, stale: true }, readErr: null };
    }
    return {
      heartbeat: { exists: false, mtime: null, stale: true },
      readErr: err instanceof Error ? err.message : String(err),
    };
  }
  const mtime = stat.mtime.toISOString();

  let incarnationId: string | undefined;
  try {
    const sidecarRaw = fs.readFileSync(filePath, 'utf8');
    const sidecar = safeJsonParse(sidecarRaw);
    if (!sidecar.err && isJsonObject(sidecar.value) && typeof sidecar.value.incarnation_id === 'string') {
      incarnationId = sidecar.value.incarnation_id;
    }
  } catch {}

  const snapshot = readHeartbeatSnapshot(filePath, currentIncarnationId);
  const stale = snapshot.status !== 'ok' || now.getTime() - snapshot.lastSeenAtMs > staleHeartbeatMs;

  return {
    heartbeat: { exists: true, mtime, stale, incarnationId },
    readErr: null,
  };
}

function parseTaskContent(
  content: string,
  seriesId: string | null,
): {
  prompt: string;
  domain: string | null;
  kind: string | null;
  displayTitle: string | null;
} {
  const parsed = safeJsonParse(content);
  const legacyAudit = seriesId === 'talk-daily-memory-governance';
  if (parsed.err || !parsed.value || typeof parsed.value !== 'object') {
    return {
      prompt: content,
      domain: legacyAudit ? 'nmem' : null,
      kind: legacyAudit ? 'memory-audit' : null,
      displayTitle: legacyAudit ? '每日记忆深度核查' : null,
    };
  }
  const obj = isJsonObject(parsed.value) ? parsed.value : {};
  const value = typeof obj.prompt === 'string' ? obj.prompt : obj.text;
  const meta = isJsonObject(obj.task_meta) ? obj.task_meta : undefined;
  return {
    prompt: typeof value === 'string' ? value : content,
    domain: typeof meta?.domain === 'string' ? meta.domain : legacyAudit ? 'nmem' : null,
    kind: typeof meta?.kind === 'string' ? meta.kind : legacyAudit ? 'memory-audit' : null,
    displayTitle: typeof meta?.title === 'string' ? meta.title : legacyAudit ? '每日记忆深度核查' : null,
  };
}

function laneFor(row: TaskRow, hasProcessingAck: boolean, now: Date): RuntimeLane {
  if (hasProcessingAck || row.status === 'processing') return 'running';
  if (row.status === 'failed') return 'failed';
  if (row.status === 'paused') return 'paused';
  if (row.status === 'completed') return 'completed';
  if (!row.process_after) return 'due';
  const ts = Date.parse(row.process_after);
  if (Number.isNaN(ts)) return 'due';
  return ts <= now.getTime() ? 'due' : 'upcoming';
}

function loadEvents(limit: number): EventView[] {
  return getRuntimeEvents({ limit });
}

interface BuildEdgesInput {
  events: EventView[];
  sessions: SessionView[];
  tasks: TaskView[];
}

function buildEdges({ events, sessions, tasks }: BuildEdgesInput): Edge[] {
  const edges: Edge[] = [];
  const seen = new Set<string>();

  function push(edge: Edge): void {
    const key = `${edge.from.kind}:${edge.from.id}|${edge.to.kind}:${edge.to.id}|${edge.rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  }

  for (const event of events) {
    if (event.causationId) {
      push({ from: { kind: 'event', id: event.id }, to: { kind: 'event', id: event.causationId }, rel: 'caused_by' });
    }
    if (event.sessionId) {
      push({ from: { kind: 'event', id: event.id }, to: { kind: 'session', id: event.sessionId }, rel: 'targets' });
    }
    if (event.taskId) {
      push({ from: { kind: 'event', id: event.id }, to: { kind: 'task', id: event.taskId }, rel: 'targets' });
    }
    if (event.agentGroupId && !event.sessionId) {
      push({
        from: { kind: 'event', id: event.id },
        to: { kind: 'agent_group', id: event.agentGroupId },
        rel: 'targets',
      });
    }
  }

  for (const session of sessions) {
    push({
      from: { kind: 'session', id: session.id },
      to: { kind: 'agent_group', id: session.agentGroupId },
      rel: 'belongs_to',
    });
  }

  const earliestInSeries = new Map<string, string>();
  for (const task of tasks) {
    if (!task.seriesId) continue;
    const current = earliestInSeries.get(task.seriesId);
    if (current === undefined || task.id < current) {
      earliestInSeries.set(task.seriesId, task.id);
    }
  }
  for (const task of tasks) {
    push({
      from: { kind: 'task', id: task.id },
      to: { kind: 'session', id: task.sessionId },
      rel: 'belongs_to',
    });
    if (task.seriesId) {
      const anchor = earliestInSeries.get(task.seriesId);
      if (anchor && anchor !== task.id) {
        push({ from: { kind: 'task', id: task.id }, to: { kind: 'task', id: anchor }, rel: 'spawned_by' });
      }
    }
  }

  return edges;
}

interface BuildSummaryInput {
  events: EventView[];
  sessions: SessionView[];
  tasks: TaskView[];
  readErrorsCount: number;
}

function buildSummary({ events, sessions, tasks, readErrorsCount }: BuildSummaryInput): RuntimeBoardSummary {
  const incidents = { info: 0, warn: 0, error: 0, critical: 0 };
  for (const event of events) {
    incidents[event.severity as RuntimeEventSeverity] += 1;
  }

  const sessionStats = {
    running: 0,
    idle: 0,
    stuck: 0,
    error: 0,
    dormant: 0,
    active: 0,
    attention: 0,
    total: sessions.length,
  };
  for (const session of sessions) {
    sessionStats[session.healthStatus] += 1;
  }
  sessionStats.active = sessionStats.running + sessionStats.idle;
  sessionStats.attention = sessionStats.stuck + sessionStats.error;

  const taskStats = { running: 0, due: 0, upcoming: 0, failed: 0, paused: 0, completed: 0 };
  for (const task of tasks) {
    taskStats[task.lane] += 1;
  }

  return {
    incidents,
    sessions: sessionStats,
    tasks: taskStats,
    readErrors: readErrorsCount,
  };
}
