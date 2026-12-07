import type Database from 'better-sqlite3';

export function screenNewMailAsNormal(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS test_screen_new_mail AFTER INSERT ON email_items BEGIN
      INSERT INTO email_gate_results (email_id, verdict, model, prompt_version, judged_at)
      VALUES (NEW.id, 'normal', 'test', 1, '2026-01-01T00:00:00.000Z');
    END;
  `);
}
