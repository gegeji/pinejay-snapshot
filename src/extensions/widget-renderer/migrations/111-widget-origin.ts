import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const NMEM_GOVERNANCE_WIDGET_ORIGIN = 'host:nmem-governance';
const DOSSIER_MARKER = '<p class="meta">记忆核查 · ';

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function backfillWidgetOrigins(db: Database.Database): number {
  if (!hasTable(db, 'nmem_governance_cases')) return 0;
  return db
    .prepare(
      `UPDATE widgets SET origin = ?
       WHERE origin = 'agent' AND (
         id IN (SELECT widget_id FROM nmem_governance_cases WHERE widget_id IS NOT NULL)
         OR (
           created_by_agent_group IN (SELECT source_agent_group_id FROM nmem_governance_cases)
           AND instr(html, ?) > 0
         )
       )`,
    )
    .run(NMEM_GOVERNANCE_WIDGET_ORIGIN, DOSSIER_MARKER).changes;
}

export function retireUnreferencedHostWidgets(db: Database.Database, now = Date.now()): string[] {
  const referenced = hasTable(db, 'nmem_governance_cases')
    ? 'SELECT widget_id FROM nmem_governance_cases WHERE widget_id IS NOT NULL'
    : 'SELECT NULL WHERE 0';
  const ids = (
    db
      .prepare(
        `UPDATE widgets SET status = 'deleted', deleted_at = ?, html = ''
         WHERE origin LIKE 'host:%' AND status <> 'deleted' AND id NOT IN (${referenced})
         RETURNING id`,
      )
      .all(now) as { id: string }[]
  )
    .map((row) => row.id)
    .sort();
  if (ids.length === 0) return ids;
  const clear = db.prepare(
    `UPDATE widget_publications
     SET html_snapshot = '', state_snapshot = NULL, rendered_png_sha256 = NULL, rendered_png_at = NULL
     WHERE widget_id = ?`,
  );
  for (const id of ids) clear.run(id);
  if (hasTable(db, 'audit_events')) {
    const at = new Date(now).toISOString();
    db.prepare(
      `INSERT INTO audit_events (
         id, timestamp, actor_kind, actor_id, action, status, target_kind, summary, metadata_json, created_at
       ) VALUES (?, ?, 'system', 'migration:widget-origin', 'widgets.retire-unreferenced-host', 'succeeded',
         'widget', ?, ?, ?)`,
    ).run(
      `audit-${randomUUID()}`,
      at,
      `Soft-deleted ${ids.length} Host-generated widgets that no nMem governance case refers to.`,
      JSON.stringify({ origin: NMEM_GOVERNANCE_WIDGET_ORIGIN, widgetIds: ids }),
      at,
    );
  }
  return ids;
}

export const migration111AddWidgetOriginAndDeleteOrphanHostWidgets: Migration = {
  version: 111,
  name: 'widget-origin',
  up: (db: Database.Database) => {
    const columns = db.prepare('PRAGMA table_info(widgets)').all() as { name: string }[];
    if (!columns.some((column) => column.name === 'origin')) {
      db.exec(`
        ALTER TABLE widgets ADD COLUMN origin TEXT NOT NULL DEFAULT 'agent'
          CHECK (origin = 'agent' OR origin LIKE 'host:_%');
      `);
    }
    backfillWidgetOrigins(db);
    retireUnreferencedHostWidgets(db);
  },
};
