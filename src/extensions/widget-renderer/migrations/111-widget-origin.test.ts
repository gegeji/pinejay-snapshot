import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migrations } from '../../../shared/db/migrations/index.js';
import {
  backfillWidgetOrigins,
  migration111AddWidgetOriginAndDeleteOrphanHostWidgets,
  NMEM_GOVERNANCE_WIDGET_ORIGIN,
  retireUnreferencedHostWidgets,
} from './111-widget-origin.js';

const DOSSIER = '<main><p class="meta">记忆核查 · 测试范围 · medium</p><h1>案卷</h1></main>';

function databaseBeforeOrigin(): BetterSqlite3.Database {
  const db = new BetterSqlite3(':memory:');
  for (const m of migrations) {
    if (m.name === migration111AddWidgetOriginAndDeleteOrphanHostWidgets.name) break;
    m.up(db);
  }
  const widget = db.prepare(
    `INSERT INTO widgets (id, created_by_session, created_by_agent_group, created_at, html, status, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  widget.run('widget_case', 'sess-talk', 'talk_agent', 10, DOSSIER, 'published', null);
  widget.run('widget_retry_1', 'sess-talk', 'talk_agent', 11, DOSSIER, 'published', null);
  widget.run('widget_retry_2', 'sess-talk', 'talk_agent', 12, DOSSIER, 'published', null);
  widget.run('widget_talk_chart', 'sess-talk', 'talk_agent', 13, '<svg></svg>', 'published', null);
  widget.run('widget_quote', 'sess-other', 'qa_agent', 14, DOSSIER, 'published', null);
  widget.run('widget_deleted', 'sess-other', 'qa_agent', 15, '', 'deleted', 16);
  const publication = db.prepare(
    `INSERT INTO widget_publications (id, widget_id, html_revision, state_version, html_snapshot, published_at)
     VALUES (?, ?, 1, 0, ?, 20)`,
  );
  publication.run('pub_case', 'widget_case', DOSSIER);
  publication.run('pub_retry_1', 'widget_retry_1', DOSSIER);
  publication.run('pub_retry_2', 'widget_retry_2', DOSSIER);
  db.prepare(
    `INSERT INTO nmem_governance_cases (case_id, source_session_id, source_agent_group_id, visibility, case_json,
       widget_id, delivery_status, created_at, updated_at)
     VALUES ('case-1', 'sess-talk', 'talk_agent', 'private', '{}', 'widget_case', 'approval_requested', 'now', 'now')`,
  ).run();
  return db;
}

function rows(db: BetterSqlite3.Database) {
  return Object.fromEntries(
    (db.prepare('SELECT id, origin, status, html FROM widgets').all() as Record<string, string>[]).map((r) => [
      r.id,
      { origin: r.origin, status: r.status, html: r.html },
    ]),
  );
}

describe('migration 111 — widget origin', () => {
  test('marks governance dossiers as Host rows and everything else as Agent work', () => {
    const db = databaseBeforeOrigin();
    migration111AddWidgetOriginAndDeleteOrphanHostWidgets.up(db);
    const byId = rows(db);
    expect(byId.widget_case.origin).toBe(NMEM_GOVERNANCE_WIDGET_ORIGIN);
    expect(byId.widget_retry_1.origin).toBe(NMEM_GOVERNANCE_WIDGET_ORIGIN);
    expect(byId.widget_retry_2.origin).toBe(NMEM_GOVERNANCE_WIDGET_ORIGIN);
    expect(byId.widget_talk_chart.origin).toBe('agent');
    expect(byId.widget_quote.origin).toBe('agent');
    expect(byId.widget_deleted.origin).toBe('agent');
  });

  test('soft-deletes only the unreferenced Host rows and records one audit event', () => {
    const db = databaseBeforeOrigin();
    migration111AddWidgetOriginAndDeleteOrphanHostWidgets.up(db);
    const byId = rows(db);
    expect(byId.widget_case).toMatchObject({ status: 'published', html: DOSSIER });
    expect(byId.widget_retry_1).toMatchObject({ status: 'deleted', html: '' });
    expect(byId.widget_retry_2).toMatchObject({ status: 'deleted', html: '' });
    expect(byId.widget_talk_chart.status).toBe('published');
    expect(byId.widget_quote.status).toBe('published');

    const snapshots = Object.fromEntries(
      (db.prepare('SELECT widget_id, html_snapshot FROM widget_publications').all() as Record<string, string>[]).map(
        (r) => [r.widget_id, r.html_snapshot],
      ),
    );
    expect(snapshots).toEqual({ widget_case: DOSSIER, widget_retry_1: '', widget_retry_2: '' });
    const deletedAt = db.prepare("SELECT deleted_at FROM widgets WHERE id='widget_retry_1'").get() as {
      deleted_at: number | null;
    };
    expect(deletedAt.deleted_at).not.toBeNull();

    const audits = db
      .prepare(
        "SELECT actor_kind, status, metadata_json FROM audit_events WHERE action='widgets.retire-unreferenced-host'",
      )
      .all() as { actor_kind: string; status: string; metadata_json: string }[];
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_kind: 'system', status: 'succeeded' });
    expect(JSON.parse(audits[0]!.metadata_json)).toEqual({
      origin: NMEM_GOVERNANCE_WIDGET_ORIGIN,
      widgetIds: ['widget_retry_1', 'widget_retry_2'],
    });
  });

  test('a repeated run changes nothing and writes no second audit event', () => {
    const db = databaseBeforeOrigin();
    migration111AddWidgetOriginAndDeleteOrphanHostWidgets.up(db);
    const before = rows(db);
    migration111AddWidgetOriginAndDeleteOrphanHostWidgets.up(db);
    expect(backfillWidgetOrigins(db)).toBe(0);
    expect(retireUnreferencedHostWidgets(db)).toEqual([]);
    expect(rows(db)).toEqual(before);
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='widgets.retire-unreferenced-host'")
      .get() as { n: number };
    expect(count.n).toBe(1);
  });

  test('rejects an origin outside the two producer classes', () => {
    const db = databaseBeforeOrigin();
    migration111AddWidgetOriginAndDeleteOrphanHostWidgets.up(db);
    expect(() => db.prepare("UPDATE widgets SET origin='host:' WHERE id='widget_quote'").run()).toThrow();
    expect(() => db.prepare("UPDATE widgets SET origin='system' WHERE id='widget_quote'").run()).toThrow();
  });
});
