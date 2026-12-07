import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { ReadingDocument } from '../../shared/util/reading-navigation.js';
import { createEmailReadingDocument } from './reading-store.js';
import {
  buildStructuredEmailDocument,
  downgradeUnsupportedSummaries,
  EmailDigestAlreadyDisposedError,
  EmailDigestValidationError,
  emailLocalTime,
  validateEmailCoverageStructure,
  type EmailSummary,
  type EmailWindowDocumentOptions,
} from './structured-digest.js';
import { describeEvidenceIssue, findEmailEvidenceIssues, type EvidenceIssue } from './evidence.js';
import { assertDeliveryActionCaller, PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { log } from '../../shared/log.js';
import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { emailReminderChoice } from './reading-reminders.js';
import { backlogBannerLine, computeBacklogFromReceived } from './digest-preprocess.js';
import {
  EMAIL_DIGEST_ACTOR,
  markEmailsSummarized,
  selectedEmailsArePending,
  selectEmailsByIds,
  type EmailItem,
} from './queries.js';
import { createUrgentReadingVersion, acceptUrgentReadingVersion } from './urgent-reading.js';
export interface EmitEmailDigestInput {
  logical_channel_id: string;
  content_md: string;
  item_ids: number[];
  summaries?: EmailSummary[];
}
export interface EmitEmailDigestDeps {
  sendMessage: (
    logicalChannelId: string,
    text: string,
    document?: ReadingDocument,
    notificationSourceIds?: number[],
  ) => Promise<void>;
  updateMessage?: (
    logicalChannelId: string,
    messageId: string,
    text: string,
    document: ReadingDocument,
  ) => Promise<void>;
  now?: () => Date;
  recordEvent?: (input: RecordRuntimeEventInput) => void;
}

export interface EmailDigestCheck {
  payload: EmitEmailDigestInput;
  rows: EmailItem[];
  issues: EvidenceIssue[];
}

export function checkEmitEmailDigest(db: Database.Database, input: unknown): EmailDigestCheck {
  const payload = parseEmitEmailDigestInput(input);
  if (!selectedEmailsArePending(db, payload.item_ids)) {
    if (emailItemsAlreadyDisposed(db, payload.item_ids)) throw new EmailDigestAlreadyDisposedError();
    throw new EmailDigestValidationError(
      'item_ids must name existing emails that are still pending (not summarized, suppressed or skipped)',
    );
  }
  return checkAgainstSources(db, payload);
}

function checkAgainstSources(db: Database.Database, payload: EmitEmailDigestInput): EmailDigestCheck {
  const rows = selectEmailsByIds(db, payload.item_ids);
  if (!payload.summaries) return { payload, rows, issues: [] };
  validateEmailCoverageStructure(rows, payload.summaries);
  return { payload, rows, issues: findEmailEvidenceIssues(rows, payload.summaries) };
}

function permanent(error: unknown, throwSite: string): never {
  if (!(error instanceof EmailDigestValidationError)) throw error;
  throw new PermanentDeliveryError(error.message, {
    reason: 'invalid-email-digest',
    throwSite: `src/extensions/email/delivery-handler.ts:${throwSite}`,
    errorClass: 'ValidationError',
  });
}

export interface EmitEmailDigestActionDeps {
  db: () => Database.Database;
  delivery: () => EmitEmailDigestDeps;
  digestLogicalChannelId: () => string | null;
}

export const EMAIL_DIGEST_AGENT_GROUP_ID = 'feed_intel';

export function createEmitEmailDigestAction(
  deps: EmitEmailDigestActionDeps,
): (
  content: Record<string, unknown>,
  session: { agent_group_id: string },
  context: { messageId: string },
) => Promise<void> {
  return async (content, session, context) => {
    assertDeliveryActionCaller(session, [EMAIL_DIGEST_AGENT_GROUP_ID], {
      action: 'emit_email_digest',
      reason: 'email-digest-caller-unauthorized',
      throwSite: 'src/extensions/email/delivery-handler.ts:createEmitEmailDigestAction:caller',
      message: `email digest refused: agent group ${session.agent_group_id} does not write email digests`,
    });
    const requested = asRecord(content).logical_channel_id;
    const digestChannel = deps.digestLogicalChannelId();
    if (digestChannel === null || (typeof requested === 'string' && requested !== digestChannel))
      throw new PermanentDeliveryError(
        digestChannel === null
          ? 'email digest refused: no digest channel is configured'
          : `email digest refused: ${requested} is not the configured digest channel`,
        {
          reason: 'email-digest-channel-unauthorized',
          throwSite: 'src/extensions/email/delivery-handler.ts:createEmitEmailDigestAction:channel',
          errorClass: 'AuthorizationError',
        },
      );
    await handleEmitEmailDigest(deps.db(), content, deps.delivery(), context.messageId);
  };
}

export async function handleEmitEmailDigest(
  db: Database.Database,
  input: unknown,
  deps: EmitEmailDigestDeps,
  operationId?: string,
): Promise<void> {
  let payload: EmitEmailDigestInput;
  try {
    payload = parseEmitEmailDigestInput(input);
  } catch (error) {
    permanent(error, 'handleEmitEmailDigest:parse');
  }
  const payloadHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const key = operationId ?? `content:${payloadHash}`;
  const existing = db.prepare('SELECT payload_hash, delivered_at FROM email_digest_operations WHERE id=?').get(key) as
    { payload_hash: string; delivered_at: string | null } | undefined;
  if (existing && existing.payload_hash !== payloadHash)
    throw new PermanentDeliveryError('Email operation cannot change its source snapshot', {
      reason: 'email-digest-snapshot-changed',
      throwSite: 'src/extensions/email/delivery-handler.ts:handleEmitEmailDigest:snapshot',
      errorClass: 'ValidationError',
    });
  if (existing?.delivered_at) return;
  if (emailItemsAlreadyDisposed(db, payload.item_ids)) return;
  let check: EmailDigestCheck;
  try {
    check = existing ? checkAgainstSources(db, payload) : checkEmitEmailDigest(db, payload);
  } catch (error) {
    permanent(error, 'handleEmitEmailDigest:validate');
  }

  const now = deps.now?.() ? new Date(deps.now()) : new Date();
  const content = withBacklogBanner(db, payload.item_ids, payload.content_md, now);
  const { rows, issues } = check;
  const supported = payload.summaries && downgradeUnsupportedSummaries(payload.summaries, issues);
  if (issues.length && !existing) {
    const downgraded = [...new Set(issues.map((issue) => issue.email_id))];
    (deps.recordEvent ?? recordRuntimeEvent)({
      severity: 'warn',
      summary: `Email digest kept ${downgraded.length} email(s) for re-reading: evidence not in saved source`,
      detail: {
        kind: 'email.digest-evidence-downgraded',
        operationId: key,
        emailIds: downgraded.join(','),
        downgradedCount: downgraded.length,
        coveredCount: payload.item_ids.length,
        issues: issues.map(describeEvidenceIssue).join('\n').slice(0, 4000),
      },
    });
  }
  const window = supported ? findEmailDigestWindow(db, payload.item_ids) : null;
  if (window) {
    if (!window.finalized_at) acceptWindowBatch(db, window.window_key, key, payload.item_ids, supported!, now);
    await finalizeEmailDigestWindow(db, window.window_key, deps, { now });
    return;
  }
  await deliverEmailOperation(
    db,
    {
      key,
      payloadHash,
      logicalChannelId: payload.logical_channel_id,
      content,
      rows,
      itemIds: payload.item_ids,
      supported,
    },
    deps,
    now,
  );
}

interface EmailOperation {
  key: string;
  payloadHash: string;
  logicalChannelId: string;
  content: string;
  rows: EmailItem[];
  itemIds: number[];
  supported?: EmailSummary[];
  window?: EmailWindowDocumentOptions;
  skippedIds?: number[];
}

async function deliverEmailOperation(
  db: Database.Database,
  operation: EmailOperation,
  deps: EmitEmailDigestDeps,
  now: Date,
): Promise<void> {
  const { key, payloadHash, rows, supported, content } = operation;
  const logicalChannelId = operation.logicalChannelId;
  const effectiveSummaries = supported?.map((entry) => {
    const row = rows.find((row) => row.id === entry.email_id)!;
    const corrected = (row as typeof row & { user_category?: string }).user_category;
    if (
      entry.status === 'displayed' &&
      (corrected === 'ignored' || emailReminderChoice(db, row.from_email, corrected ?? entry.category) === 'mute')
    )
      return { ...entry, status: 'ignored' as const, reason: '读者明确选择不再提醒或忽略本封邮件' };
    return corrected && ['action', 'information', 'research'].includes(corrected)
      ? { ...entry, category: corrected as EmailSummary['category'] }
      : entry;
  });
  if (effectiveSummaries)
    for (let i = 0; i < effectiveSummaries.length; i++) {
      const entry = effectiveSummaries[i];
      if (
        entry.status === 'merged' &&
        effectiveSummaries.find((target) => target.email_id === entry.merged_into)?.status !== 'displayed'
      )
        effectiveSummaries[i] = { ...entry, status: 'ignored', reason: '合并目标已按明确偏好忽略' };
    }
  const document = effectiveSummaries
    ? createEmailReadingDocument(db, {
        logicalChannelId,
        contentMd: content,
        sourceKey: key,
        rows,
        summaries: effectiveSummaries!,
        ...(operation.window
          ? {
              documentFactory: (id: string) =>
                buildStructuredEmailDocument(id, rows, effectiveSummaries!, operation.window),
            }
          : {}),
      })
    : undefined;
  db.prepare('INSERT OR IGNORE INTO email_digest_operations VALUES (?, ?, ?, ?, NULL)').run(
    key,
    payloadHash,
    document?.id ?? null,
    JSON.stringify(effectiveSummaries ?? operation.itemIds),
  );
  const savedEffects = db
    .prepare('SELECT * FROM email_digest_effects WHERE operation_id=? ORDER BY effect_key')
    .all(key) as DigestEffect[];
  if (!savedEffects.length && document) {
    const urgentIds = [
      ...new Set(
        rows
          .map((row) => (row as typeof row & { urgent_platform_message_id?: string }).urgent_platform_message_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const unsent = document.items.filter(
      (item) =>
        !rows.some(
          (row) =>
            row.id === Number(item.id) &&
            Boolean((row as typeof row & { urgent_platform_message_id?: string }).urgent_platform_message_id),
        ),
    );
    db.transaction(() => {
      for (const messageId of urgentIds) {
        const urgentDocument = createUrgentReadingVersion(
          db,
          logicalChannelId,
          messageId,
          key,
          effectiveSummaries!,
          now,
        );
        db.prepare('INSERT INTO email_digest_effects VALUES (?,?,?,?,NULL)').run(
          key,
          `edit:${messageId}`,
          urgentDocument.id,
          null,
        );
      }
      if (
        unsent.some(
          (item) => emailReminderChoice(db, item.metadata?.sender ?? '', item.metadata?.category) !== 'mute',
        ) ||
        (operation.window && !document.items.length && document.appendix?.entries.length)
      )
        db.prepare('INSERT INTO email_digest_effects VALUES (?,?,?,?,NULL)').run(
          key,
          'send',
          document.id,
          urgentIds.length ? JSON.stringify(unsent.map((item) => Number(item.id))) : null,
        );
    })();
  } else if (!savedEffects.length && !document)
    db.prepare('INSERT INTO email_digest_effects VALUES (?,?,?,?,NULL)').run(key, 'send', null, null);
  const effects = db
    .prepare('SELECT * FROM email_digest_effects WHERE operation_id=? ORDER BY effect_key DESC')
    .all(key) as DigestEffect[];
  for (const effect of effects) {
    if (effect.delivered_at) continue;
    const effectDocument = effect.document_id
      ? (JSON.parse(
          (
            db.prepare('SELECT document_json FROM email_digest_readers WHERE id=?').get(effect.document_id) as {
              document_json: string;
            }
          ).document_json,
        ) as ReadingDocument)
      : undefined;
    if (effect.effect_key.startsWith('edit:')) {
      if (!deps.updateMessage) throw new Error('Urgent digest update capability is unavailable');
      await deps.updateMessage(logicalChannelId, effect.effect_key.slice(5), content, effectDocument!);
    } else
      await deps.sendMessage(
        logicalChannelId,
        content,
        effectDocument,
        effect.notification_source_ids_json ? JSON.parse(effect.notification_source_ids_json) : undefined,
      );
    db.transaction(() => {
      if (effect.effect_key.startsWith('edit:')) acceptUrgentReadingVersion(db, effect.document_id!);
      db.prepare('UPDATE email_digest_effects SET delivered_at=? WHERE operation_id=? AND effect_key=?').run(
        now.toISOString(),
        key,
        effect.effect_key,
      );
    })();
  }
  const skipped = new Set(operation.skippedIds ?? []);
  const completed = (
    effectiveSummaries
      ? effectiveSummaries.filter((entry) => entry.status !== 'pending').map((entry) => entry.email_id)
      : operation.itemIds
  ).filter((id) => !skipped.has(id));
  db.transaction(() => {
    markEmailsSummarized(db, completed, now.toISOString(), `email_digest_operations.id=${key}`);
    markEmailsSkippedAfterRetries(db, [...skipped], now.toISOString());
    db.prepare('UPDATE email_digest_operations SET delivered_at=? WHERE id=?').run(now.toISOString(), key);
  })();
}

function markEmailsSkippedAfterRetries(db: Database.Database, ids: number[], at: string): void {
  const update = db.prepare(
    `UPDATE email_items
        SET disposition='skipped', disposition_at=?, disposition_reason=?, disposition_actor=?
      WHERE id=? AND disposition IS NULL`,
  );
  for (const id of ids) update.run(at, 'two digest windows ended without a supported summary', EMAIL_DIGEST_ACTOR, id);
}

interface EmailDigestWindowRow {
  window_key: string;
  logical_channel_id: string;
  period_start: string | null;
  period_end: string;
  email_ids_json: string;
  suppressed_ids_json: string;
  batch_count: number;
  deadline_at: string;
  finalized_at: string | null;
}

function findEmailDigestWindow(db: Database.Database, itemIds: number[]): EmailDigestWindowRow | null {
  const candidates = db
    .prepare(
      `SELECT w.* FROM email_digest_windows w, json_each(w.email_ids_json) j
        WHERE j.value = ? ORDER BY w.created_at DESC`,
    )
    .all(itemIds[0]) as EmailDigestWindowRow[];
  return (
    candidates.find((window) => {
      const ids = new Set(JSON.parse(window.email_ids_json) as number[]);
      return itemIds.every((id) => ids.has(id));
    }) ?? null
  );
}

const UNWRITTEN_IN_WINDOW = '本窗口截止时还没有整理完，留到下一个窗口。';

function acceptWindowBatch(
  db: Database.Database,
  windowKey: string,
  operationId: string,
  itemIds: number[],
  coverage: EmailSummary[],
  now: Date,
): void {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM email_digest_batches WHERE operation_id=?').get(operationId)) return;
    const covered = new Map(
      (
        db.prepare('SELECT coverage_json FROM email_digest_batches WHERE window_key=?').all(windowKey) as Array<{
          coverage_json: string;
        }>
      ).flatMap((batch) => (JSON.parse(batch.coverage_json) as EmailSummary[]).map((entry) => [entry.email_id, entry])),
    );
    const repeated = itemIds.filter((id) => covered.has(id));
    if (repeated.length)
      log.warn('Email digest batch repeats emails already covered; keeping the earlier coverage', {
        windowKey,
        operationId,
        repeated: repeated.join(','),
        kept: itemIds.length - repeated.length,
      });
    const fresh = coverage
      .filter((entry) => !covered.has(entry.email_id))
      .map((entry): EmailSummary => {
        const earlier = entry.status === 'merged' ? covered.get(entry.merged_into!) : undefined;
        return earlier && earlier.status !== 'displayed'
          ? { email_id: entry.email_id, status: 'pending', reason: UNWRITTEN_IN_WINDOW }
          : entry;
      });
    if (!fresh.length) return;
    db.prepare('INSERT INTO email_digest_batches VALUES (?,?,?,?)').run(
      operationId,
      windowKey,
      JSON.stringify(fresh),
      now.toISOString(),
    );
  })();
}

const finalizing = new Set<string>();

export async function finalizeEmailDigestWindow(
  db: Database.Database,
  windowKey: string,
  deps: EmitEmailDigestDeps,
  opts: { now?: Date; expired?: boolean } = {},
): Promise<void> {
  if (finalizing.has(windowKey)) return;
  const window = db.prepare('SELECT * FROM email_digest_windows WHERE window_key=?').get(windowKey) as
    EmailDigestWindowRow | undefined;
  if (!window) return;
  const key = `window:${windowKey}`;
  const operation = db.prepare('SELECT delivered_at FROM email_digest_operations WHERE id=?').get(key) as
    { delivered_at: string | null } | undefined;
  if (operation?.delivered_at) return;
  const now = opts.now ?? deps.now?.() ?? new Date();
  const ids = JSON.parse(window.email_ids_json) as number[];
  const covered = new Map<number, EmailSummary>();
  for (const batch of db
    .prepare('SELECT coverage_json FROM email_digest_batches WHERE window_key=? ORDER BY accepted_at')
    .all(windowKey) as Array<{ coverage_json: string }>)
    for (const entry of JSON.parse(batch.coverage_json) as EmailSummary[]) covered.set(entry.email_id, entry);
  if (!window.finalized_at && !opts.expired && ids.some((id) => !covered.has(id))) return;
  finalizing.add(windowKey);
  try {
    const rows = selectEmailsByIds(db, ids).filter((row) => operation || row.disposition === null);
    db.prepare('UPDATE email_digest_windows SET finalized_at=COALESCE(finalized_at, ?) WHERE window_key=?').run(
      now.toISOString(),
      windowKey,
    );
    if (!rows.length) return;
    const coverage = rows.map(
      (row): EmailSummary =>
        covered.get(row.id) ?? { email_id: row.id, status: 'pending', reason: UNWRITTEN_IN_WINDOW },
    );
    const skippedIds = coverage
      .filter(
        (entry) =>
          entry.status === 'pending' &&
          (rows.find((row) => row.id === entry.email_id)!.digest_pending_rounds ?? 0) >= 1,
      )
      .map((entry) => entry.email_id);
    const summaries = coverage.map((entry) =>
      skippedIds.includes(entry.email_id)
        ? { email_id: entry.email_id, status: 'ignored' as const, reason: '连续两个窗口都没能整理完，已跳过' }
        : entry,
    );
    const suppressedIds = JSON.parse(window.suppressed_ids_json) as number[];
    const content = withBacklogBanner(db, ids, '邮件摘要', now);
    await deliverEmailOperation(
      db,
      {
        key,
        payloadHash: key,
        logicalChannelId: window.logical_channel_id,
        content,
        rows,
        itemIds: rows.map((row) => row.id),
        supported: summaries,
        skippedIds,
        window: {
          title: emailWindowTitle(window),
          periodStart: window.period_start ?? undefined,
          suppressed: selectEmailsByIds(db, suppressedIds).map((row) => ({
            row,
            reason: row.disposition_reason ?? '',
          })),
        },
      },
      deps,
      now,
    );
    const stillPending = summaries.filter((entry) => entry.status === 'pending').map((entry) => entry.email_id);
    if (stillPending.length)
      db.prepare(
        `UPDATE email_items SET digest_pending_rounds = digest_pending_rounds + 1
          WHERE disposition IS NULL AND id IN (${stillPending.map(() => '?').join(',')})`,
      ).run(...stillPending);
  } finally {
    finalizing.delete(windowKey);
  }
}

export async function finalizeDueEmailDigestWindows(
  db: Database.Database,
  deps: EmitEmailDigestDeps,
  now = new Date(),
): Promise<void> {
  const due = db
    .prepare(
      `SELECT w.window_key FROM email_digest_windows w
         LEFT JOIN email_digest_operations o ON o.id = 'window:' || w.window_key
        WHERE (w.finalized_at IS NULL AND w.deadline_at <= ?)
           OR (w.finalized_at IS NOT NULL AND o.id IS NOT NULL AND o.delivered_at IS NULL)`,
    )
    .all(now.toISOString()) as Array<{ window_key: string }>;
  for (const { window_key } of due) await finalizeEmailDigestWindow(db, window_key, deps, { now, expired: true });
}

function emailWindowTitle(window: EmailDigestWindowRow): string {
  const end = emailLocalTime(window.period_end);
  const part =
    ({ '09': '上午', '14': '下午', '19': '晚上' } as Record<string, string>)[window.window_key.slice(-2)] ?? '';
  return `邮件摘要 · ${end.slice(0, 5)} ${part}${window.period_start ? `（${emailLocalTime(window.period_start)} 至 ${end}）` : ''}`;
}
interface DigestEffect {
  effect_key: string;
  document_id: string | null;
  notification_source_ids_json: string | null;
  delivered_at: string | null;
}

function withBacklogBanner(db: Database.Database, itemIds: number[], contentMd: string, now: Date): string {
  const rows = selectEmailsByIds(db, itemIds);
  const backlog = computeBacklogFromReceived(
    rows.map((row) => row.received_at),
    now,
  );
  if (!backlog.isBacklog) return contentMd;

  const banner = backlogBannerLine(backlog.oldestAgeDays);
  const withoutExisting = contentMd.replace(/^\s*⚠️\s*积压补发[^\n]*\n?/u, '').replace(/^\n+/, '');
  return `${banner}\n\n${withoutExisting}`;
}

function parseEmitEmailDigestInput(input: unknown): EmitEmailDigestInput {
  const value = asRecord(input);
  const logicalChannelId = value.logical_channel_id;
  const contentMd = value.content_md;
  const itemIds = value.item_ids;
  const summaries = value.summaries;

  if (
    (summaries !== undefined && !Array.isArray(summaries)) ||
    typeof logicalChannelId !== 'string' ||
    logicalChannelId.trim() === '' ||
    typeof contentMd !== 'string' ||
    contentMd.trim() === '' ||
    !Array.isArray(itemIds) ||
    itemIds.length === 0 ||
    !itemIds.every(isPositiveInteger) ||
    new Set(itemIds).size !== itemIds.length ||
    (summaries !== undefined && !Array.isArray(summaries))
  ) {
    throw new EmailDigestValidationError('invalid email digest payload');
  }

  return {
    summaries: (summaries as EmailSummary[] | undefined)?.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const { host_withheld: _hostOnly, ...agentFields } = entry;
      return agentFields;
    }),
    logical_channel_id: logicalChannelId,
    content_md: contentMd,
    item_ids: itemIds,
  };
}

function emailItemsAlreadyDisposed(db: Database.Database, itemIds: number[]): boolean {
  const uniqueIds = Array.from(new Set(itemIds));
  if (uniqueIds.length === 0) return false;
  const placeholders = uniqueIds.map(() => '?').join(',');
  const row = db
    .prepare(
      `
        SELECT COUNT(*) AS count
        FROM email_items
        WHERE id IN (${placeholders})
          AND disposition IS NOT NULL
      `,
    )
    .get(...uniqueIds) as { count: number };
  return row.count === uniqueIds.length;
}
function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}
function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}
