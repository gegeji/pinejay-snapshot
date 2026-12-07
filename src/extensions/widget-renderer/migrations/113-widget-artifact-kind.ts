import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';
import { widgetArtifactKindOf } from '../visual-contract-validation.js';

export const migration113AddWidgetArtifactKind: Migration = {
  version: 113,
  name: 'widget-artifact-kind',
  up: (db: Database.Database) => {
    db.exec('ALTER TABLE widgets ADD COLUMN artifact_kind TEXT');
    const rows = db.prepare(`SELECT id, html FROM widgets WHERE html <> ''`).all() as { id: string; html: string }[];
    const write = db.prepare('UPDATE widgets SET artifact_kind = ? WHERE id = ?');
    for (const row of rows) {
      const kind = widgetArtifactKindOf(row.html);
      if (kind) write.run(kind, row.id);
    }
  },
};
