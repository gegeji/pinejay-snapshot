import type Database from 'better-sqlite3';
import { newId } from '../../shared/contracts/shared/ids.js';
import {
  initialReadingPosition,
  type ReadingPosition,
  type ReadingDocument,
} from '../../shared/util/reading-navigation.js';
import { buildEmailDigestCards } from './telegram-reader.js';
import { buildStructuredEmailDocument, type EmailSummary } from './structured-digest.js';
import type { EmailItem } from './queries.js';
export function createEmailReadingDocument(
  db: Database.Database,
  args: {
    logicalChannelId: string;
    contentMd: string;
    sourceKey: string;
    rows?: EmailItem[];
    summaries?: EmailSummary[];
    documentFactory?: (id: string) => ReadingDocument;
  },
): ReadingDocument {
  const existing = db
    .prepare('SELECT document_json FROM email_digest_readers WHERE source_key=?')
    .get(args.sourceKey) as { document_json: string } | undefined;
  if (existing) return JSON.parse(existing.document_json);
  const id = newId('erd');
  const cards = buildEmailDigestCards(args.contentMd);
  const document = args.documentFactory
    ? args.documentFactory(id)
    : args.rows && args.summaries
      ? buildStructuredEmailDocument(id, args.rows, args.summaries)
      : {
          id,
          title: '邮件摘要',
          overview: '按编号查看本批摘要。旧格式没有可靠来源映射，原邮件按标题检索。',
          items: cards
            .filter((card) => card.title !== '总览')
            .map((card, index) => ({
              id: String(index),
              ordinal: index + 1,
              title: card.title,
              body: card.body,
              sourceIds: [],
            })),
        };
  const banner = args.contentMd.match(/^\s*(⚠️\s*积压补发[^\n]*)/u)?.[1];
  if (banner) {
    document.overview = `${banner}\n\n${document.overview}`;
    document.items.forEach((item) => {
      item.body = `${banner}\n\n${item.body}`;
    });
  }
  db.prepare(
    'INSERT INTO email_digest_readers (id, logical_channel_id, content_md, cards_json, created_at, source_key, document_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    args.logicalChannelId,
    args.contentMd,
    JSON.stringify(cards),
    new Date().toISOString(),
    args.sourceKey,
    JSON.stringify(document),
  );
  return document;
}
export function bindEmailReadingMessage(
  db: Database.Database,
  documentId: string,
  platformId: string,
  messageId: string,
  threadId: string | null,
  replaceDocument = false,
): void {
  if (replaceDocument)
    db.prepare(
      'UPDATE email_reading_messages SET document_id=?,position_json=? WHERE platform_id=? AND message_id=? AND thread_id IS ? AND document_id<>?',
    ).run(documentId, JSON.stringify(initialReadingPosition()), platformId, messageId, threadId, documentId);
  db.prepare('INSERT OR IGNORE INTO email_reading_messages VALUES (?, ?, ?, ?, ?)').run(
    documentId,
    platformId,
    messageId,
    threadId,
    JSON.stringify(initialReadingPosition()),
  );
}
export function readBoundEmailDocument(
  db: Database.Database,
  documentId: string,
  platformId: string,
  messageId: string,
  threadId: string | null,
): { document: ReadingDocument; position: ReadingPosition } | null {
  const row = db
    .prepare(
      `SELECT d.document_json, m.position_json FROM email_digest_readers d JOIN email_reading_messages m ON m.document_id=d.id WHERE d.id=? AND m.platform_id=? AND m.message_id=? AND m.thread_id IS ?`,
    )
    .get(documentId, platformId, messageId, threadId) as { document_json: string; position_json: string } | undefined;
  return row ? { document: JSON.parse(row.document_json), position: JSON.parse(row.position_json) } : null;
}
export function saveEmailReadingPosition(
  db: Database.Database,
  platformId: string,
  messageId: string,
  position: ReadingPosition,
): void {
  db.prepare('UPDATE email_reading_messages SET position_json=? WHERE platform_id=? AND message_id=?').run(
    JSON.stringify(position),
    platformId,
    messageId,
  );
}
