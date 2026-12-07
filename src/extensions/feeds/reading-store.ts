import type Database from 'better-sqlite3';
import { newId } from '../../shared/contracts/shared/ids.js';
import {
  initialReadingPosition,
  type ReadingDocument,
  type ReadingPosition,
  type ReadingItem,
} from '../../shared/util/reading-navigation.js';
export function createReadingDocument(
  db: Database.Database,
  args: {
    kind: 'feed' | 'email';
    sourceKey: string;
    logicalChannelId: string;
    title: string;
    overview: string;
    overviewFirst?: boolean;
    items: Omit<ReadingItem, 'ordinal'>[];
  },
): ReadingDocument {
  const existing = db.prepare('SELECT document_json FROM feed_briefings WHERE id=?').get(args.sourceKey) as
    { document_json: string | null } | undefined;
  if (existing?.document_json) return JSON.parse(existing.document_json);
  const document: ReadingDocument = {
    id: newId('frd'),
    title: args.title,
    overview: args.overview,
    overviewFirst: args.overviewFirst,
    items: args.items.map((item, index) => ({ ...item, ordinal: index + 1 })),
  };
  db.prepare('UPDATE feed_briefings SET reading_id=?, document_json=? WHERE id=?').run(
    document.id,
    JSON.stringify(document),
    args.sourceKey,
  );
  return document;
}
export function bindReadingMessage(
  db: Database.Database,
  documentId: string,
  platformId: string,
  messageId: string,
  threadId: string | null,
): void {
  db.prepare('INSERT OR IGNORE INTO feed_reading_messages VALUES (?, ?, ?, ?, ?)').run(
    documentId,
    platformId,
    messageId,
    threadId,
    JSON.stringify(initialReadingPosition()),
  );
}
export function readBoundDocument(
  db: Database.Database,
  documentId: string,
  platformId: string,
  messageId: string,
  threadId: string | null,
): { document: ReadingDocument; position: ReadingPosition } | null {
  const row = db
    .prepare(
      `SELECT d.document_json, m.position_json FROM feed_briefings d JOIN feed_reading_messages m ON m.document_id=d.reading_id WHERE d.reading_id=? AND m.platform_id=? AND m.message_id=? AND m.thread_id IS ?`,
    )
    .get(documentId, platformId, messageId, threadId) as { document_json: string; position_json: string } | undefined;
  return row ? { document: JSON.parse(row.document_json), position: JSON.parse(row.position_json) } : null;
}
export function saveReadingPosition(
  db: Database.Database,
  platformId: string,
  messageId: string,
  position: ReadingPosition,
): void {
  db.prepare('UPDATE feed_reading_messages SET position_json=? WHERE platform_id=? AND message_id=?').run(
    JSON.stringify(position),
    platformId,
    messageId,
  );
}
