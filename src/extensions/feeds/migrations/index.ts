import type Database from 'better-sqlite3';

import { migration001CreateFeedSchema } from './001-initial.js';
import { migration002AddDeliveryOperationIds } from './002-operation-ids.js';
import { migration003AllowXHomeSourceKind } from './003-x-home-source-kind.js';
import { migration004CreateEmailItems } from './004-email-items.js';
import { migration005RecreateEmailUnsummarizedIndex } from './005-email-indexes.js';
import { migration006AddFeedBriefingReason } from './006-feed-briefings-reason.js';
import { migration007CreateFeedback } from './007-feedback-table.js';
import { migration008AddUniqueActiveFeedbackIndex } from './008-feedback-unique-index.js';
import { migration009AddSourceMinInterval } from './009-source-min-interval.js';
import { migration010BackfillSourceMinInterval } from './010-source-min-interval-backfill.js';
import { migration011CreateEmailDigestReaders } from './011-email-digest-readers.js';
import { migration012AddTelegraphStorage } from './012-telegraph.js';
import { migration013AllowExternalJsonSourceKind } from './013-external-json-source-kind.js';
import { migration014AddReadingDocuments } from './014-reading-documents.js';
import { migration015AddSourceCuration } from './015-source-curation.js';
import { migration016AddReadingPreferences } from './016-reading-preferences.js';
import { migration017CreateEmailUrgentCoverage } from './017-email-urgent-coverage.js';
import { migration018AddEmailDisposition } from './018-email-disposition.js';
import { migration019SuppressDuplicateEmailsByMessageId } from './019-email-message-key.js';
import { migration020CreateEmailDigestWindows } from './020-email-digest-windows.js';
import { migration021CreateEmailGateResults } from './021-email-gate.js';
import { migration022CreateEmailProviderIds } from './022-email-provider-ids.js';
import { migration023AddEmailReceivedIndex } from './023-email-received-index.js';

export interface FeedMigration {
  version: number;
  name: string;
  transaction?: boolean;
  up: (db: Database.Database) => void;
}

const migrations: FeedMigration[] = [
  migration001CreateFeedSchema,
  migration002AddDeliveryOperationIds,
  migration003AllowXHomeSourceKind,
  migration004CreateEmailItems,
  migration005RecreateEmailUnsummarizedIndex,
  migration006AddFeedBriefingReason,
  migration007CreateFeedback,
  migration008AddUniqueActiveFeedbackIndex,
  migration009AddSourceMinInterval,
  migration010BackfillSourceMinInterval,
  migration011CreateEmailDigestReaders,
  migration012AddTelegraphStorage,
  migration013AllowExternalJsonSourceKind,
  migration014AddReadingDocuments,
  migration015AddSourceCuration,
  migration016AddReadingPreferences,
  migration017CreateEmailUrgentCoverage,
  migration018AddEmailDisposition,
  migration019SuppressDuplicateEmailsByMessageId,
  migration020CreateEmailDigestWindows,
  migration021CreateEmailGateResults,
  migration022CreateEmailProviderIds,
  migration023AddEmailReceivedIndex,
];

export function applyMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_version').all() as Array<{ version: number }>).map((r) => r.version),
  );
  const insert = db.prepare('INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)');

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;

    const runMigration = () => {
      migration.up(db);
      insert.run(migration.version, migration.name, new Date().toISOString());
    };

    if (migration.transaction === false) {
      runMigration();
    } else {
      db.transaction(runMigration)();
    }
  }
}
