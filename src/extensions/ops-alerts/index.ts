import fs from 'fs';
import path from 'path';

import { makeAckStore } from '../../shared/db/ack-store.js';
import { getDb, hasTable } from '../../shared/db/connection.js';
import { getMessagingGroupByPlatform, getPrimaryLogicalChannelBinding } from '../../shared/db/index.js';
import { getAllIssueAcks } from '../../shared/db/issue-acks.js';
import { queryRecoveredMcpIssues } from '../../core/runtime-board/query-issues.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';
import { log } from '../../shared/log.js';
import { resolveBackendSession, writeOutboundDirect } from '../../core/session/session-manager.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { randomBytes } from 'crypto';

import { createPendingApproval, deletePendingApproval } from '../../shared/db/sessions.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { renderPlainNotice } from '../../shared/notifications/plain-notice.js';
import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { SUSTAINED_WINDOW_MS } from './alert-tiers.js';
import { silenceCallbackData } from './silence-callback.js';
import {
  computeIssueKey,
  evaluateOpsAlerts,
  type OpsAlertNotice,
  type AlertGroup,
  type OpsAlertAck,
  type OpsAlertEventRow,
  type OpsAlertsState,
} from './evaluate.js';
import { opsAlertsHost } from './host-context.js';
import { OPS_ALERT_SILENCE_ACTION, type OpsAlertSilencePayload } from './silence.js';

const ADMIN_LOGICAL_CHANNEL_ID = 'admin';
const ADMIN_AGENT_GROUP_ID = 'admin_agent';
const OPS_ALERTS_LOCAL_NAME = 'ops-alerts';
const STATE_FILE = () => path.join(opsAlertsHost.get().dataDir, 'ops-alerts-state.json');
const SCAN_BATCH_LIMIT = 500;
const SCAN_LOOKBACK_MS = 60_000;
const DEFAULT_TICK_INTERVAL_MS = 15 * 60_000;
let periodicTask: NonOverlappingPeriodicTask | null = null;
const alreadyStopped = Promise.resolve();

export interface StartOpsAlertsOptions {
  tickIntervalMs?: number;
}

export function armOpsAlertsWatermark(at = new Date()): void {
  if (readScanState().watermark !== null) return;
  const watermark = new Date(at.getTime() - 1).toISOString();
  writeScanState({ watermark, floor: watermark, scanned: {} });
}

export function startOpsAlerts(opts: StartOpsAlertsOptions = {}): void {
  if (periodicTask && !periodicTask.isStopped()) {
    log.info('Ops alerts already running, skipping double-start');
    return;
  }
  const interval = opts.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: interval,
    runImmediately: true,
    tick: tickOnce,
  });
  periodicTask.start();
  log.info('Ops alerts started', { intervalMs: interval });
}

export function stopOpsAlerts(): Promise<void> {
  if (!periodicTask) return alreadyStopped;
  const wasRunning = periodicTask.isRunning();
  const stopped = periodicTask.stop();
  if (wasRunning) {
    log.info('Ops alerts stopped');
  }
  return stopped;
}

async function tickOnce(): Promise<void> {
  try {
    const now = new Date();
    const { watermark, floor, scanned } = readScanState();
    const events =
      watermark === null
        ? []
        : (getDb()
            .prepare(
              `SELECT id, kind, severity, occurred_at, created_at, agent_group_id, summary, detail_json
                 FROM runtime_events
                WHERE created_at > ?
                  AND severity IN ('warn', 'error', 'critical')
                  AND id NOT IN (SELECT value FROM json_each(?))
                ORDER BY created_at ASC, id ASC
                LIMIT ${SCAN_BATCH_LIMIT}`,
            )
            .all(lookbackStart(watermark, floor), JSON.stringify(Object.keys(scanned))) as OpsAlertEventRow[]);

    const acks = loadAcksMap();
    const ackStore = makeAckStore(getDb());
    const state: OpsAlertsState = { watermark, suppressedUntil: ackStore.loadAll() };
    const recoveredEventIds = new Set<string>();
    const recoveryByGroup = new Map<string, Set<string>>();
    for (const event of events) {
      if (event.kind !== 'agent.mcp-tool-error' || !event.agent_group_id) continue;
      let recovered = recoveryByGroup.get(event.agent_group_id);
      if (!recovered) {
        recovered = queryRecoveredMcpIssues(event.agent_group_id, now.getTime());
        recoveryByGroup.set(event.agent_group_id, recovered);
      }
      if (recovered.has(computeIssueKey(event))) recoveredEventIds.add(event.id);
    }
    const result = evaluateOpsAlerts(
      events,
      state,
      now,
      acks,
      recoveredEventIds,
      recentFailureCounts(events, now, recoveryByGroup),
      agentDisplayName,
    );

    if (result.text !== null) {
      queueAlertMessage(result.notice!, result.groups);
      log.info('Ops alert pushed to admin channel', { events: events.length, groups: result.groups.length });
    }

    for (const group of result.groups) {
      const until = result.state.suppressedUntil[group.key];
      if (until) ackStore.markEmitted(group.key, now, Date.parse(until) - now.getTime());
    }

    const nextFloor = watermark === null ? result.state.watermark : floor;
    writeScanState(nextScanState(result.state.watermark, nextFloor, scanned, events));
    ackStore.pruneExpired(now);
  } catch (err) {
    log.error('Ops alerts tick failed', { err });
  }
}

function loadAcksMap(): Map<string, OpsAlertAck> {
  return new Map(getAllIssueAcks().map((row) => [row.issue_key, { until: row.until, reason: row.reason }]));
}

function agentDisplayName(agentGroupId: string): string | null {
  try {
    return getAgentGroup(agentGroupId)?.name?.trim() || null;
  } catch {
    return null;
  }
}

const SUSTAINED_KINDS = ['agent.mcp-tool-error', 'agent.sdk-error'] as const;

function recentFailureCounts(
  batch: readonly OpsAlertEventRow[],
  now: Date,
  recoveryByGroup: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (!batch.some((row) => (SUSTAINED_KINDS as readonly string[]).includes(row.kind))) return counts;
  const newest = batch.reduce((latest, row) => (row.occurred_at > latest ? row.occurred_at : latest), '');
  const since = new Date(
    Math.min(now.getTime(), Date.parse(newest) || now.getTime()) - SUSTAINED_WINDOW_MS,
  ).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT id, kind, severity, occurred_at, agent_group_id, summary, detail_json
         FROM runtime_events
        WHERE occurred_at > ?
          AND severity IN ('warn', 'error', 'critical')
          AND kind IN (${SUSTAINED_KINDS.map(() => '?').join(', ')})`,
    )
    .all(since, ...SUSTAINED_KINDS) as OpsAlertEventRow[];
  for (const row of rows) {
    const key = computeIssueKey(row);
    if (row.agent_group_id && recoveryByGroup.get(row.agent_group_id)?.has(key)) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function newAlertApprovalId(): string {
  return `appr-${randomBytes(8).toString('base64url')}`;
}

export function queueAlertMessage(notice: OpsAlertNotice, groups: readonly AlertGroup[]): void {
  const target = resolveAdminTarget();
  const copy = noticeCopy.opsAlert;
  const approvalId = newAlertApprovalId();
  const { session } = resolveBackendSession(ADMIN_AGENT_GROUP_ID);
  const payload: OpsAlertSilencePayload = {
    kind: groups[0]?.representative.kind ?? '',
    agentGroupId: groups.length === 1 ? (groups[0]?.agentGroupId ?? null) : null,
    issueKeys: [...new Set(groups.flatMap((group) => group.issueKeys))],
  };
  const silenceLabel = groups.length === 1 ? copy.silence : copy.silenceAll;
  createPendingApproval({
    approval_id: approvalId,
    session_id: session.id,
    request_id: approvalId,
    action: OPS_ALERT_SILENCE_ACTION,
    payload: JSON.stringify(payload),
    created_at: new Date().toISOString(),
    agent_group_id: ADMIN_AGENT_GROUP_ID,
    channel_type: target.binding.channel_type,
    platform_id: target.binding.platform_id,
    title: notice.headline,
    question: notice.body.join('\n'),
    options_json: JSON.stringify([{ value: 'silence_6h', label: silenceLabel, selectedLabel: copy.silencedToast }]),
  });
  const content = renderPlainNotice({
    headline: notice.headline,
    body: notice.body,
    buttons: [
      [
        ...(notice.viewUrl ? [{ text: copy.view, url: notice.viewUrl }] : []),
        { text: silenceLabel, callbackData: silenceCallbackData(approvalId) },
      ],
    ],
  });
  try {
    writeAdminMessage(target, session.id, newId('ops-alert'), JSON.stringify(content));
  } catch (err) {
    deletePendingApproval(approvalId);
    throw err;
  }
}

interface AdminTarget {
  binding: NonNullable<ReturnType<typeof getPrimaryLogicalChannelBinding>>;
}

function resolveAdminTarget(): AdminTarget {
  const binding = getPrimaryLogicalChannelBinding(ADMIN_LOGICAL_CHANNEL_ID);
  if (!binding) {
    throw new Error('ops-alerts: admin logical channel has no primary binding');
  }
  const mg = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
  if (!mg) {
    throw new Error(
      `ops-alerts: admin binding points at unknown messaging group ${binding.channel_type}/${binding.platform_id}`,
    );
  }
  ensureOpsAlertDestination(mg.id);
  return { binding };
}

function writeAdminMessage(target: AdminTarget, sessionId: string, id: string, content: string): void {
  writeOutboundDirect(ADMIN_AGENT_GROUP_ID, sessionId, {
    id,
    kind: 'chat',
    platformId: target.binding.platform_id,
    channelType: target.binding.channel_type,
    threadId: target.binding.thread_id,
    content,
  });
}

export function queueAdminNotice(text: string, id = newId('ops-alert')): void {
  const target = resolveAdminTarget();
  const { session } = resolveBackendSession(ADMIN_AGENT_GROUP_ID);
  writeAdminMessage(target, session.id, id, JSON.stringify({ text }));
}

function ensureOpsAlertDestination(messagingGroupId: string): void {
  if (!hasTable(getDb(), 'agent_destinations')) return;
  const existing = getDb()
    .prepare(
      `SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND target_type = 'channel' AND target_id = ? LIMIT 1`,
    )
    .get(ADMIN_AGENT_GROUP_ID, messagingGroupId);
  if (existing) return;
  getDb()
    .prepare(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, ?, 'channel', ?, ?)`,
    )
    .run(ADMIN_AGENT_GROUP_ID, OPS_ALERTS_LOCAL_NAME, messagingGroupId, new Date().toISOString());
  log.info('ops-alerts: created admin channel destination', { messagingGroupId });
}

interface PersistedScanState {
  watermark: string | null;
  floor: string | null;
  scanned: Record<string, string>;
}

function readScanState(): PersistedScanState {
  try {
    const raw = fs.readFileSync(STATE_FILE(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<Record<keyof PersistedScanState, unknown>>;
    const watermark = typeof parsed.watermark === 'string' ? parsed.watermark : null;
    const floor = watermark !== null && typeof parsed.floor === 'string' ? parsed.floor : null;
    const scanned: Record<string, string> = {};
    if (watermark !== null && parsed.scanned && typeof parsed.scanned === 'object') {
      for (const [id, createdAt] of Object.entries(parsed.scanned as Record<string, unknown>)) {
        if (typeof createdAt === 'string') scanned[id] = createdAt;
      }
    }
    return { watermark, floor, scanned };
  } catch {
    return { watermark: null, floor: null, scanned: {} };
  }
}

function writeScanState(state: PersistedScanState): void {
  fs.mkdirSync(opsAlertsHost.get().dataDir, { recursive: true });
  fs.writeFileSync(STATE_FILE(), JSON.stringify(state satisfies PersistedScanState, null, 2));
}

function lookbackStart(watermark: string, floor: string | null): string {
  const at = Date.parse(watermark);
  const since = Number.isFinite(at) ? new Date(at - SCAN_LOOKBACK_MS).toISOString() : watermark;
  return floor !== null && floor > since ? floor : since;
}

function nextScanState(
  watermark: string | null,
  floor: string | null,
  previous: Readonly<Record<string, string>>,
  batch: readonly OpsAlertEventRow[],
): PersistedScanState {
  if (watermark === null) return { watermark, floor: null, scanned: {} };
  const since = lookbackStart(watermark, floor);
  const keptFloor = floor !== null && since === floor ? floor : null;
  const scanned: Record<string, string> = {};
  for (const [id, createdAt] of Object.entries(previous)) {
    if (createdAt > since) scanned[id] = createdAt;
  }
  for (const row of batch) {
    if (row.created_at > since) scanned[row.id] = row.created_at;
  }
  return { watermark, floor: keptFloor, scanned };
}
