import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { ReadingDocument } from '../../shared/util/reading-navigation.js';
import { selectEmailsByIds, type EmailItem } from './queries.js';
import { buildStructuredEmailDocument, type EmailSummary } from './structured-digest.js';
import { createEmailReadingDocument } from './reading-store.js';
import { backlogBannerLine, computeBacklogFromReceived } from './digest-preprocess.js';

type UrgentCoverage = EmailSummary & { merged_from?: number[] };
interface UrgentBatch {
  source_ids_json: string;
  coverage_json: string;
  current_document_id: string | null;
}
export function saveUrgentBatch(
  db: Database.Database,
  logicalChannelId: string,
  messageId: string,
  rows: EmailItem[],
): void {
  const ordered = rows;
  db.prepare('INSERT OR IGNORE INTO email_urgent_batches VALUES (?,?,?,?,NULL)').run(
    logicalChannelId,
    messageId,
    JSON.stringify(ordered.map((row) => row.id)),
    JSON.stringify(
      ordered.map((row) => ({ email_id: row.id, status: 'pending', reason: '快速提醒已发送，等待完整整理' })),
    ),
  );
}

export function createUrgentReadingVersion(
  db: Database.Database,
  logicalChannelId: string,
  messageId: string,
  operationId: string,
  incoming: EmailSummary[],
  now: Date,
): ReadingDocument {
  let batch = db
    .prepare('SELECT * FROM email_urgent_batches WHERE logical_channel_id=? AND platform_message_id=?')
    .get(logicalChannelId, messageId) as UrgentBatch | undefined;
  if (!batch) {
    const rows = db
      .prepare('SELECT * FROM email_items WHERE urgent_platform_message_id=? ORDER BY datetime(received_at),id')
      .all(messageId) as EmailItem[];
    saveUrgentBatch(db, logicalChannelId, messageId, rows);
    batch = db
      .prepare('SELECT * FROM email_urgent_batches WHERE logical_channel_id=? AND platform_message_id=?')
      .get(logicalChannelId, messageId) as UrgentBatch;
  }
  const ids = JSON.parse(batch.source_ids_json) as number[];
  const previous = JSON.parse(batch.coverage_json) as UrgentCoverage[];
  const coverage = ids.map((id): UrgentCoverage => {
    const old = previous.find((entry) => entry.email_id === id)!;
    const next = incoming.find((entry) => entry.email_id === id);
    if (!next || (old.status !== 'pending' && next.status === 'pending')) return old;
    const mergedFrom = incoming
      .filter((entry) => entry.status === 'merged' && entry.merged_into === id && !ids.includes(entry.email_id))
      .map((entry) => entry.email_id);
    return mergedFrom.length ? { ...next, merged_from: mergedFrom } : next;
  });
  const mergedSources = coverage.flatMap((entry) =>
    (entry.merged_from ?? []).map((email_id) => ({
      email_id,
      status: 'merged' as const,
      merged_into: entry.email_id,
    })),
  );
  const rows = selectEmailsByIds(db, [...ids, ...mergedSources.map((entry) => entry.email_id)]);
  const backlog = computeBacklogFromReceived(
    rows.filter((row) => ids.includes(row.id)).map((row) => row.received_at),
    now,
  );
  const document = createEmailReadingDocument(db, {
    logicalChannelId,
    contentMd: backlog.isBacklog ? `${backlogBannerLine(backlog.oldestAgeDays)}\n\n急件整理` : '急件整理',
    sourceKey: `urgent:${createHash('sha256')
      .update(JSON.stringify([logicalChannelId, messageId, operationId]))
      .digest('hex')}`,
    documentFactory: (id) => {
      const visible = coverage.filter((entry) => entry.status === 'displayed');
      const local = coverage.filter(
        (entry) => entry.status !== 'merged' || visible.some((target) => target.email_id === entry.merged_into),
      );
      const normalized = coverage.map((entry) =>
        local.includes(entry)
          ? entry
          : { ...entry, status: 'ignored' as const, reason: `合并到另一摘要中的邮件 ${entry.merged_into}` },
      );
      const built = buildStructuredEmailDocument(id, rows, [
        ...normalized,
        ...mergedSources.map((entry) =>
          normalized.some((target) => target.email_id === entry.merged_into && target.status === 'displayed')
            ? entry
            : { ...entry, status: 'ignored' as const, reason: `合并到另一摘要中的邮件 ${entry.merged_into}` },
        ),
      ]);
      const items = ids.map((sourceId, index) => {
        const item = built.items.find((item) => item.id === String(sourceId));
        if (item) return { ...item, ordinal: index + 1 };
        const row = rows.find((row) => row.id === sourceId)!;
        const state = coverage.find((entry) => entry.email_id === sourceId)!;
        return {
          id: String(sourceId),
          ordinal: index + 1,
          title: row.subject,
          body:
            state.status === 'merged'
              ? `已合并到邮件 ${state.merged_into}。`
              : `${state.status === 'pending' ? '待补读' : '已忽略'}：${state.reason}`,
          sourceIds: [sourceId],
          original: `发件人：${row.from_email}\n主题：${row.subject}\n\n${row.body}`,
          metadata: { sender: row.from_email.toLowerCase(), coverage: state.status },
        };
      });
      return { ...built, title: '急件整理', overviewFirst: true, items };
    },
  });
  db.prepare('INSERT OR IGNORE INTO email_urgent_versions VALUES (?,?,?,?,?)').run(
    document.id,
    logicalChannelId,
    messageId,
    batch.current_document_id,
    JSON.stringify(coverage),
  );
  return document;
}

export function acceptUrgentReadingVersion(db: Database.Database, documentId: string): void {
  db.prepare(
    `UPDATE email_urgent_batches SET current_document_id=?, coverage_json=(SELECT coverage_json FROM email_urgent_versions WHERE document_id=?)
    WHERE (logical_channel_id,platform_message_id)=(SELECT logical_channel_id,platform_message_id FROM email_urgent_versions WHERE document_id=?)`,
  ).run(documentId, documentId, documentId);
}
