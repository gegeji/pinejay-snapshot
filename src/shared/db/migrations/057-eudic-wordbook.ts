import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration057CreateEudicWordbook: Migration = {
  version: 57,
  name: 'eudic-wordbook',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE eudic_imports (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        source_name TEXT NOT NULL,
        source_size INTEGER NOT NULL,
        source_mtime INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
        imported_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_eudic_imports_active ON eudic_imports(active) WHERE active = 1;

      CREATE TABLE eudic_words (
        import_id TEXT NOT NULL REFERENCES eudic_imports(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        word_key TEXT NOT NULL,
        word TEXT NOT NULL,
        phon TEXT NOT NULL DEFAULT '',
        definition TEXT NOT NULL DEFAULT '',
        context TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (import_id, ordinal)
      );
      CREATE INDEX idx_eudic_words_import_order ON eudic_words(import_id, ordinal);
      CREATE INDEX idx_eudic_words_word_key ON eudic_words(word_key);
    `);
  },
};
