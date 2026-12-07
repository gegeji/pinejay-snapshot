import { createHash } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { log } from '../../../shared/log.js';

import { registerSqlFunctions } from './connection.js';

const FINGERPRINT_COLUMNS = [
  's.fragment_id',
  'f.raw_text',
  's.span_start',
  's.span_end',
  's.excerpt',
  's.subject_id',
  's.kind',
  's.attribute',
  's.object_id',
  's.object_as',
  's.value',
  's.content',
  's.holder_id',
  's.hedged',
  's.said_at',
  's.valid_from',
  's.valid_to',
  's.time_text',
  's.rank',
] as const;

export const STATEMENT_FINGERPRINT_SQL = `chronicle_sha256(json_array(${FINGERPRINT_COLUMNS.join(',')}))`;

const DEFINITION = createHash('sha256').update(STATEMENT_FINGERPRINT_SQL).digest('hex').slice(0, 16);

export const STATEMENT_FINGERPRINT_JOIN = `LEFT JOIN statement_fingerprints sf
  ON sf.statement_id = s.id AND sf.definition = '${DEFINITION}'`;

export const STORED_STATEMENT_FINGERPRINT_SQL = `COALESCE(sf.fingerprint, ${STATEMENT_FINGERPRINT_SQL})`;

const STATEMENT_COLUMNS = FINGERPRINT_COLUMNS.filter((c) => c.startsWith('s.')).map((c) => c.slice(2));

// Delete, then insert: an INSERT OR REPLACE inside a trigger would take the
// conflict policy of the statement that fired it (INSERT OR IGNORE INTO
// statements would then keep an old value), and a plain insert after the
// delete cannot conflict.
const CLEAR = (idSql: string) => `DELETE FROM statement_fingerprints WHERE statement_id = ${idSql};
    INSERT INTO statement_fingerprints (statement_id, definition, fingerprint) VALUES (${idSql}, '${DEFINITION}', NULL);`;
const CLEAR_FRAGMENT = (idSql: string) => `UPDATE statement_fingerprints SET fingerprint = NULL
     WHERE fingerprint IS NOT NULL AND statement_id IN (SELECT id FROM statements WHERE fragment_id = ${idSql});`;

const TRIGGERS: Record<string, string> = {
  statement_fingerprints_statement_ai: `AFTER INSERT ON statements BEGIN ${CLEAR('NEW.id')} END`,
  statement_fingerprints_statement_au: `AFTER UPDATE OF id, ${STATEMENT_COLUMNS.join(', ')} ON statements BEGIN
    DELETE FROM statement_fingerprints WHERE statement_id = OLD.id;
    ${CLEAR('NEW.id')}
  END`,
  statement_fingerprints_statement_ad: `AFTER DELETE ON statements BEGIN
    DELETE FROM statement_fingerprints WHERE statement_id = OLD.id;
  END`,
  statement_fingerprints_fragment_ai: `AFTER INSERT ON fragments BEGIN ${CLEAR_FRAGMENT('NEW.id')} END`,
  statement_fingerprints_fragment_au: `AFTER UPDATE OF id, raw_text ON fragments BEGIN
    ${CLEAR_FRAGMENT('OLD.id')}
    ${CLEAR_FRAGMENT('NEW.id')}
  END`,
  statement_fingerprints_fragment_ad: `AFTER DELETE ON fragments BEGIN ${CLEAR_FRAGMENT('OLD.id')} END`,
};

export function applyStatementFingerprintSchema(db: Database): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS statement_fingerprints (
      statement_id INTEGER PRIMARY KEY,
      definition TEXT NOT NULL,
      fingerprint TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_statement_fingerprints_due
      ON statement_fingerprints(statement_id) WHERE fingerprint IS NULL;
  `);
  for (const [name, body] of Object.entries(TRIGGERS)) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} ${body};`);
  }
  if (!db.prepare(`SELECT 1 FROM pragma_function_list WHERE name = 'chronicle_sha256'`).get()) registerSqlFunctions(db);
  db.prepare(`DELETE FROM statement_fingerprints WHERE definition != ?`).run(DEFINITION);
  db.prepare(
    `INSERT OR IGNORE INTO statement_fingerprints (statement_id, definition, fingerprint)
     SELECT id, ?, NULL FROM statements`,
  ).run(DEFINITION);
  return refreshStatementFingerprints(db);
}

export function refreshStatementFingerprints(db: Database): number {
  return db
    .prepare(
      `UPDATE statement_fingerprints AS sf
          SET fingerprint = (SELECT ${STATEMENT_FINGERPRINT_SQL}
                               FROM statements s JOIN fragments f ON f.id = s.fragment_id
                              WHERE s.id = sf.statement_id)
        WHERE sf.fingerprint IS NULL AND sf.definition = '${DEFINITION}'
          AND EXISTS (SELECT 1 FROM statements s JOIN fragments f ON f.id = s.fragment_id WHERE s.id = sf.statement_id)`,
    )
    .run().changes;
}

export function refreshStatementFingerprintsAfterWrite(db: Database): void {
  try {
    refreshStatementFingerprints(db);
  } catch (err) {
    log.warn('statement fingerprint refill failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
