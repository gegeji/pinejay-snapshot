import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { getReadonlyDb } from './db/connection.js';
import {
  enqueueClarificationDelivery,
  readPendingClarificationDeliveryOperations,
  reconcileClarificationDeliveryReceipt,
  reenqueuePendingClarificationDeliveries,
  type ClarificationDeliveryOperation,
  type ClarificationDeliveryReceiptStatus,
} from './clarification-delivery-ledger.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';
import { log } from '../../shared/log.js';
import { noticeContent, noticeText } from '../../shared/notifications/plain-notice.js';
import { resolveChronicleRouting } from './bootstrap.js';
import { chronicleConfig, chronicleHost } from './host.js';

const SURFACER_ACTOR = 'host-surfacer';
const CHRONICLE_AGENT_GROUP_ID = 'chronicle_agent';

const DEFAULT_MAX_QUESTIONS = 3;

const MAX_ASKS = 3;

const SURFACE_PRIORITY: Readonly<Record<string, number>> = {
  system_check: 0,
  correction_target: 0,
  relation_conflict: 1,
  date_conflict: 1,
  ownership_conflict: 2,
  entity_merge: 3,
  person_merge: 3,
  person_name: 4,
  narrative_conflict: 5,
  person_gender: 6,
  source_flag_reclassify: 7,
};

export interface DueClarificationRow {
  id: number;
  question: string;
}

export interface ClarificationSurfacerDeps {
  enqueueOutbound: (operation: ClarificationDeliveryOperation) => void;
  cancelOutbound?: (operation: ClarificationDeliveryOperation) => boolean;
  sessionId: string;
  route: { platformId: string | null; channelType: string | null; threadId: string | null };
  readDeliveryReceipts?: (
    sessionId: string,
    outboundMessageIds: readonly string[],
  ) => ClarificationDeliveryReceiptStatus[];
  mode?: 'high' | 'evening';
  recoverPending?: boolean;
  nowIso: string;
  idemDate?: string;
  maxQuestions?: number;
}

export interface ClarificationSurfacerResult {
  surfaced: number;
  requestIds?: number[];
}

function loadDueRows(nowIso: string, limit: number, riskLevels: readonly string[]): DueClarificationRow[] {
  const db = getReadonlyDb();
  const types = Object.keys(SURFACE_PRIORITY);
  const typeParams: Record<string, string> = {};
  const inList = types
    .map((t, i) => {
      typeParams[`t${i}`] = t;
      return `$t${i}`;
    })
    .join(', ');
  const riskParams: Record<string, string> = {};
  const riskList = riskLevels
    .map((risk, i) => {
      riskParams[`risk${i}`] = risk;
      return `$risk${i}`;
    })
    .join(', ');
  const tierCase = `CASE request_type ${types
    .map((t) => `WHEN '${t}' THEN ${SURFACE_PRIORITY[t]}`)
    .join(' ')} ELSE 99 END`;
  const rows = db
    .prepare(
      `SELECT id, question
         FROM clarification_requests
        WHERE status IN ('open','asked')
          AND COALESCE(json_extract(CASE WHEN json_valid(resolution_note) THEN resolution_note ELSE '{}' END, '$.kind'), '') != 'panel-answer'
          AND risk_level IN (${riskList})
          AND request_type IN (${inList})
          AND asked_count < $maxAsks
          -- SQLite's bare TRIM() strips spaces only; name the whitespace set so
          -- a tab/newline-only question is filtered here too, not just in JS.
          AND TRIM(question, char(32) || char(9) || char(10) || char(13)) <> ''
          AND (next_ask_after IS NULL OR next_ask_after <= $now)
          AND NOT EXISTS (
            SELECT 1 FROM clarification_delivery_ledger ledger
             WHERE ledger.request_id = clarification_requests.id
               AND ledger.state IN ('queued', 'delivered')
          )
        ORDER BY ${tierCase},
                 datetime(created_at) ASC,
                 id ASC
        LIMIT $limit`,
    )
    .all({ ...typeParams, ...riskParams, now: nowIso, limit, maxAsks: MAX_ASKS }) as Array<{
    id: number;
    question: string;
  }>;
  return rows.map((r) => ({ id: r.id, question: r.question }));
}

export function composeDigestMessage(rows: DueClarificationRow[]): string {
  const valid = rows.filter((r) => r.question.trim().length > 0);
  if (valid.length === 0) return '';
  const withLink = (r: DueClarificationRow): string => r.question.trim();
  if (valid.length === 1) return noticeText({ headline: '有件事想跟你确认一下', body: [withLink(valid[0])] });
  return noticeText({
    headline: '有几件事想跟你确认一下',
    body: valid.map((r, index) => `${index + 1}. ${withLink(r)}`),
  });
}

export function buildIdemKey(ids: number[], dateIso: string): string {
  const day = dateIso.slice(0, 10);
  const sorted = [...ids].sort((a, b) => a - b).join(',');
  return `clarif-digest:${day}:${sorted}`;
}

export function buildClarificationOperationId(
  ids: number[],
  dateIso: string,
  message: string,
  mode: 'high' | 'evening',
): string {
  const base = buildIdemKey(ids, dateIso).replace(
    'clarif-digest:',
    mode === 'high' ? 'clarif-high:' : 'clarif-digest:',
  );
  return `${base}:${createHash('sha256').update(message).digest('hex').slice(0, 16)}`;
}

function toWholeSecondIso(value: string): string {
  return value.replace(/(T\d{2}:\d{2}:\d{2})\.\d+Z$/, '$1Z');
}

export async function runClarificationSurfacer(deps: ClarificationSurfacerDeps): Promise<ClarificationSurfacerResult> {
  const { sessionId, route } = deps;
  const queueOperation = deps.enqueueOutbound;
  const nowIso = toWholeSecondIso(deps.nowIso);

  if (deps.recoverPending ?? true) {
    const pending = readPendingClarificationDeliveryOperations(sessionId);
    const receipts =
      deps.readDeliveryReceipts?.(
        sessionId,
        pending.map((operation) => operation.outboundMessageId),
      ) ?? [];
    for (const receipt of receipts) {
      if (receipt.status === 'delivered' && receipt.deliveredAt !== null) {
        reconcileClarificationDeliveryReceipt(
          {
            operationId: receipt.operationId,
            outboundMessageId: receipt.outboundMessageId,
            deliveredAt: toWholeSecondIso(receipt.deliveredAt),
          },
          SURFACER_ACTOR,
        );
      }
    }
    reenqueuePendingClarificationDeliveries(
      sessionId,
      queueOperation,
      new Set(receipts.map((receipt) => receipt.outboundMessageId)),
      deps.cancelOutbound,
    );
  }

  const limit = deps.maxQuestions ?? DEFAULT_MAX_QUESTIONS;
  const mode = deps.mode ?? 'evening';
  const rows = loadDueRows(nowIso, limit, mode === 'high' ? ['high'] : ['medium', 'low']);

  const surfaceable = rows.filter((r) => r.question.trim().length > 0);
  const message = composeDigestMessage(surfaceable);

  if (message.length === 0) {
    return { surfaced: 0 };
  }

  const ids = surfaceable.map((r) => r.id);
  const operationId = buildClarificationOperationId(ids, deps.idemDate ?? nowIso, message, mode);
  enqueueClarificationDelivery(
    {
      operationId,
      sessionId,
      outboundMessageId: operationId,
      messageText: message,
      route,
      requestIds: ids,
      createdAt: nowIso,
    },
    queueOperation,
  );

  log.info('clarification-surfacer run', { surfaced: ids.length, requestIds: ids });
  return { surfaced: ids.length, requestIds: ids };
}

const SURFACER_TICK_MS = 30 * 1000;
const EVENING_HOUR_LOCAL = 21;
const SURFACER_STATE_FILE = 'clarification-surfacer-state.json';

export function localDateHour(now: Date, tz: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour };
}

export function shouldRunEveningPass(
  now: Date,
  tz: string,
  lastSurfacedDate: string | null,
): { run: boolean; date: string } {
  const { date, hour } = localDateHour(now, tz);
  return { run: hour >= EVENING_HOUR_LOCAL && lastSurfacedDate !== date, date };
}

function readLastSurfacedDate(statePath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { lastSurfacedDate?: unknown };
    return typeof parsed.lastSurfacedDate === 'string' ? parsed.lastSurfacedDate : null;
  } catch {
    return null;
  }
}

function writeLastSurfacedDate(statePath: string, date: string): void {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, `${JSON.stringify({ lastSurfacedDate: date })}\n`);
  } catch (err) {
    log.warn('clarification-surfacer: state write failed', { err });
  }
}

let periodicTask: NonOverlappingPeriodicTask | null = null;
const alreadyStopped = Promise.resolve();

function readDeliveryReceiptsFromSession(
  sessionId: string,
  outboundMessageIds: readonly string[],
): ClarificationDeliveryReceiptStatus[] {
  if (outboundMessageIds.length === 0) return [];
  return chronicleHost()
    .messages.receipt(CHRONICLE_AGENT_GROUP_ID, sessionId, outboundMessageIds)
    .map((receipt) => {
      const deliveredAt =
        receipt.deliveredAt === null
          ? null
          : receipt.deliveredAt.includes('T')
            ? receipt.deliveredAt
            : `${receipt.deliveredAt.replace(' ', 'T')}Z`;
      return {
        operationId: receipt.messageId,
        outboundMessageId: receipt.messageId,
        status: receipt.status,
        deliveredAt,
      };
    });
}

async function surfacerTick(): Promise<void> {
  try {
    const routing = resolveChronicleRouting();
    if (!routing) return;

    const now = new Date();
    const common = {
      nowIso: now.toISOString(),
      sessionId: routing.sessionId,
      route: { platformId: routing.platformId, channelType: routing.channelType, threadId: routing.threadId },
      readDeliveryReceipts: readDeliveryReceiptsFromSession,
      cancelOutbound: (operation: ClarificationDeliveryOperation) =>
        chronicleHost().messages.cancel(
          CHRONICLE_AGENT_GROUP_ID,
          operation.sessionId,
          operation.outboundMessageId,
          'clarification snapshot superseded',
        ) === 'cancelled',
      enqueueOutbound: (operation: ClarificationDeliveryOperation) =>
        chronicleHost().messages.send(CHRONICLE_AGENT_GROUP_ID, operation.sessionId, {
          id: operation.outboundMessageId,
          kind: 'chat',
          platformId: operation.route.platformId,
          channelType: operation.route.channelType,
          threadId: operation.route.threadId,
          content: JSON.stringify(noticeContent(operation.messageText)),
        }),
    };
    await runClarificationSurfacer({ ...common, mode: 'high' });

    const statePath = path.join(
      chronicleHost().state.dir(CHRONICLE_AGENT_GROUP_ID, routing.sessionId),
      SURFACER_STATE_FILE,
    );
    const { run, date } = shouldRunEveningPass(
      now,
      chronicleConfig.get().install.timezone,
      readLastSurfacedDate(statePath),
    );
    if (!run) return;
    await runClarificationSurfacer({ ...common, mode: 'evening', idemDate: date, recoverPending: false });

    writeLastSurfacedDate(statePath, date);
  } catch (err) {
    log.error('clarification-surfacer tick failed', { err });
  }
}

export function startClarificationSurfacer(): void {
  if (periodicTask && !periodicTask.isStopped()) {
    log.info('Clarification surfacer already running, skipping double-start');
    return;
  }
  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: SURFACER_TICK_MS,
    runImmediately: true,
    unrefTimer: true,
    tick: surfacerTick,
  });
  periodicTask.start();
}

export function stopClarificationSurfacer(): Promise<void> {
  return periodicTask?.stop() ?? alreadyStopped;
}
