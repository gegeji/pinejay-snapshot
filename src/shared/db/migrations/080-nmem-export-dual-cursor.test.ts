import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration041CreateNmemExportCursor } from './041-nmem-export-cursor.js';
import { migration080AddNmemExportDualCursor } from './080-nmem-export-dual-cursor.js';

describe('migration080AddNmemExportDualCursor nmem export dual cursor', () => {
  it('keeps legacy rows nullable so the exporter can identify and anchor them once', () => {
    const db = new Database(':memory:');
    migration041CreateNmemExportCursor.up(db);
    db.prepare(
      `INSERT INTO nmem_export_cursor (session_id, last_seq, thread_created, updated_at)
       VALUES ('legacy', 101, 1, '2026-08-03T00:00:00Z')`,
    ).run();

    migration080AddNmemExportDualCursor.up(db);

    expect(
      db
        .prepare('SELECT last_seq, last_in_seq, last_out_seq FROM nmem_export_cursor WHERE session_id = ?')
        .get('legacy'),
    ).toEqual({ last_seq: 101, last_in_seq: null, last_out_seq: null });
  });

  it('is idempotent and permits explicit zero frontiers for new rows', () => {
    const db = new Database(':memory:');
    migration041CreateNmemExportCursor.up(db);
    migration080AddNmemExportDualCursor.up(db);
    expect(() => migration080AddNmemExportDualCursor.up(db)).not.toThrow();

    db.prepare(
      `INSERT INTO nmem_export_cursor
         (session_id, last_seq, last_in_seq, last_out_seq, thread_created, updated_at)
       VALUES ('new', 0, 0, 0, 0, '2026-08-03T00:00:00Z')`,
    ).run();
    expect(
      db.prepare('SELECT last_in_seq, last_out_seq FROM nmem_export_cursor WHERE session_id = ?').get('new'),
    ).toEqual({ last_in_seq: 0, last_out_seq: 0 });
  });
});
