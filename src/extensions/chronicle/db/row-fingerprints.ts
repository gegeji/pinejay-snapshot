import { createHash } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { log } from '../../../shared/log.js';

import { registerSqlFunctions } from './connection.js';

export interface RowFingerprintSpec {
  store: string;
  table: string;
  columns: readonly string[];
  expression: string;
}

interface RegisteredSpec extends RowFingerprintSpec {
  definition: string;
}

const SPECS = new Map<string, RegisteredSpec>();
const keyOf = (store: string, table: string) => `${store}\u0000${table}`;
const IDENT = /^[a-z_][a-z0-9_]*$/;

export function registerRowFingerprint(spec: RowFingerprintSpec): void {
  for (const name of [spec.store, spec.table, ...spec.columns]) {
    if (!IDENT.test(name)) throw new Error(`row fingerprint name '${name}' is not a plain identifier`);
  }
  const definition = createHash('sha256')
    .update(JSON.stringify([spec.table, spec.columns, spec.expression]))
    .digest('hex')
    .slice(0, 16);
  SPECS.set(keyOf(spec.store, spec.table), { ...spec, columns: [...spec.columns], definition });
}

export function rowFingerprintSql(
  store: string,
  table: string,
  expression: string,
): { join: string; fingerprint: string } {
  const spec = SPECS.get(keyOf(store, table));
  if (!spec || spec.expression !== expression) return { join: '', fingerprint: expression };
  return {
    join: `LEFT JOIN row_fingerprints rf ON rf.store = '${store}' AND rf.row_table = '${table}'
             AND rf.row_id = x.id AND rf.definition = '${spec.definition}'`,
    fingerprint: `COALESCE(rf.fingerprint, ${expression})`,
  };
}

function triggerName(spec: RegisteredSpec, suffix: string): string {
  return `row_fingerprints_${spec.store}_${spec.table}_${suffix}`;
}

function clearSql(spec: RegisteredSpec, idSql: string): string {
  // Delete, then insert: an INSERT OR REPLACE inside a trigger would take the
  // conflict policy of the statement that fired it.
  return `DELETE FROM row_fingerprints WHERE store = '${spec.store}' AND row_table = '${spec.table}' AND row_id = ${idSql};
    INSERT INTO row_fingerprints (store, row_table, row_id, definition, fingerprint)
      VALUES ('${spec.store}', '${spec.table}', ${idSql}, '${spec.definition}', NULL);`;
}

export function applyRowFingerprintSchema(db: Database): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS row_fingerprints (
      store TEXT NOT NULL,
      row_table TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      definition TEXT NOT NULL,
      fingerprint TEXT,
      PRIMARY KEY (store, row_table, row_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_row_fingerprints_due
      ON row_fingerprints(store, row_table, row_id) WHERE fingerprint IS NULL;
  `);
  if (SPECS.size === 0) return 0;
  if (!db.prepare(`SELECT 1 FROM pragma_function_list WHERE name = 'chronicle_sha256'`).get()) registerSqlFunctions(db);
  for (const spec of SPECS.values()) {
    const removeOld = `DELETE FROM row_fingerprints WHERE store = '${spec.store}' AND row_table = '${spec.table}' AND row_id = OLD.id;`;
    const triggers: Record<string, string> = {
      ai: `AFTER INSERT ON ${spec.table} BEGIN ${clearSql(spec, 'NEW.id')} END`,
      au: `AFTER UPDATE OF id, ${spec.columns.join(', ')} ON ${spec.table} BEGIN ${removeOld} ${clearSql(spec, 'NEW.id')} END`,
      ad: `AFTER DELETE ON ${spec.table} BEGIN ${removeOld} END`,
    };
    for (const [suffix, body] of Object.entries(triggers)) {
      const name = triggerName(spec, suffix);
      db.exec(`DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} ${body};`);
    }
    db.prepare(`DELETE FROM row_fingerprints WHERE store = ? AND row_table = ? AND definition != ?`).run(
      spec.store,
      spec.table,
      spec.definition,
    );
    db.prepare(
      `INSERT OR IGNORE INTO row_fingerprints (store, row_table, row_id, definition, fingerprint)
       SELECT ?, ?, id, ?, NULL FROM ${spec.table}`,
    ).run(spec.store, spec.table, spec.definition);
  }
  return refreshRowFingerprints(db);
}

export function refreshRowFingerprints(db: Database): number {
  let filled = 0;
  for (const spec of SPECS.values()) {
    filled += db
      .prepare(
        `UPDATE row_fingerprints AS rf
            SET fingerprint = (SELECT ${spec.expression} FROM ${spec.table} x WHERE x.id = rf.row_id)
          WHERE rf.fingerprint IS NULL AND rf.store = '${spec.store}' AND rf.row_table = '${spec.table}'
            AND rf.definition = '${spec.definition}'
            AND EXISTS (SELECT 1 FROM ${spec.table} x WHERE x.id = rf.row_id)`,
      )
      .run().changes;
  }
  return filled;
}

export function refreshRowFingerprintsAfterWrite(db: Database): void {
  try {
    refreshRowFingerprints(db);
  } catch (err) {
    log.warn('row fingerprint refill failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
