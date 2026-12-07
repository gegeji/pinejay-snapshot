import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { migrations } from '../../../shared/db/migrations/index.js';
import { migration113AddWidgetArtifactKind } from './113-widget-artifact-kind.js';
import { migration114AddWidgetHtmlUpdatedAt } from './114-widget-html-updated-at.js';

const CHART =
  '<div data-nanoclaw-contract="1" data-nanoclaw-kind="chart" data-nanoclaw-style="data-chart"><svg></svg></div>';

function databaseBefore(name: string): BetterSqlite3.Database {
  const db = new BetterSqlite3(':memory:');
  for (const m of migrations) {
    if (m.name === name) break;
    m.up(db);
  }
  return db;
}

function insert(db: BetterSqlite3.Database, id: string, html: string, extra: { lastUpdatedAt?: number } = {}) {
  db.prepare(
    `INSERT INTO widgets (id, created_by_agent_group, created_at, html, status, last_updated_at)
     VALUES (?, 'g', 1000, ?, 'draft', ?)`,
  ).run(id, html, extra.lastUpdatedAt ?? null);
}

describe('widget-artifact-kind migration', () => {
  test('backfills the declared kind and leaves rows without a valid one empty', () => {
    const db = databaseBefore(migration113AddWidgetArtifactKind.name);
    insert(db, 'w_chart', CHART);
    insert(db, 'w_bad', '<div data-nanoclaw-kind="poster">x</div>');
    insert(db, 'w_deleted', '');
    migration113AddWidgetArtifactKind.up(db);
    const kinds = Object.fromEntries(
      (db.prepare('SELECT id, artifact_kind FROM widgets').all() as { id: string; artifact_kind: string | null }[]).map(
        (row) => [row.id, row.artifact_kind],
      ),
    );
    expect(kinds).toEqual({ w_chart: 'chart', w_bad: null, w_deleted: null });
  });
});

describe('widget-html-updated-at migration', () => {
  test('takes the last state write, or creation when there was none', () => {
    const db = databaseBefore(migration114AddWidgetHtmlUpdatedAt.name);
    insert(db, 'w_state', CHART, { lastUpdatedAt: 5000 });
    insert(db, 'w_plain', CHART);
    migration114AddWidgetHtmlUpdatedAt.up(db);
    const times = Object.fromEntries(
      (db.prepare('SELECT id, html_updated_at FROM widgets').all() as { id: string; html_updated_at: number }[]).map(
        (row) => [row.id, row.html_updated_at],
      ),
    );
    expect(times).toEqual({ w_state: 5000, w_plain: 1000 });
  });
});
