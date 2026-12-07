import type { Database } from 'better-sqlite3';

import { writeAudit } from './audit.js';
import { holdsPanelAnswer, mergeClarificationContext, sameClarificationScope } from './clarification-scope.js';
import { foldedAliasAdditions } from './han-normalize.js';
import { nowIso, parseStringArray } from './helpers.js';
import { applyCheckAnswerSchema } from './check-answers.js';
import { rejudgeWithContext, removeOldChecks } from './check-cutover.js';
import { applyCheckSuspectSchema } from './check-suspects.js';
import { applyStatementSchema } from './statements.js';
import { removeLegacyFormat } from './legacy-format-removal.js';

export function applyInitSchema(db: Database): void {
  db.exec(INIT_SCHEMA_SQL);
  db.exec(INIT_ANCHOR_INSERT_SQL);
  db.exec(MIGRATE_FRAGMENT_CLAIMS_SQL);
  applyStatementSchema(db, (table, col, decl) => addColumnIfMissing(db, table, col, decl));
  applyCheckAnswerSchema(db);
}

export function applyMigrations(db: Database): { applied: string[]; skipped: string[] } {
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const col of ['is_self', 'is_hearsay', 'is_archival', 'is_ai_generated'] as const) {
    if (addColumnIfMissing(db, 'fragments', col, 'INTEGER DEFAULT 0')) applied.push(`fragments.${col}`);
    else skipped.push(`fragments.${col}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fragments_is_self ON fragments(is_self);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fragments_is_hearsay ON fragments(is_hearsay);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fragments_is_archival ON fragments(is_archival);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fragments_is_ai_generated ON fragments(is_ai_generated);`);

  db.exec(MIGRATE_PENDING_TOPICS_SQL);
  db.exec(MIGRATE_CLARIFICATION_REQUESTS_SQL);
  db.exec(MIGRATE_AUDIT_LOG_SQL);

  applied.push(...migrateClarificationDedup(db));

  db.exec(MIGRATE_CLARIFICATION_UNIQUE_INDEX_SQL);
  db.exec(MIGRATE_FRAGMENT_CLAIMS_SQL);

  // ── entity merge surface: merged_into tombstone pointer + entity_merges ledger ──
  // merged_into is the SOLE source of truth for "this entity was merged away"
  // (the display_name 「［已并入#N］」 suffix is derived/cosmetic). SQLite ADD COLUMN
  // with a REFERENCES clause is only legal when the default is NULL — which it is.
  if (addColumnIfMissing(db, 'entities', 'merged_into', 'INTEGER DEFAULT NULL REFERENCES entities(id)'))
    applied.push('entities.merged_into');
  else skipped.push('entities.merged_into');
  db.exec(MIGRATE_ENTITY_MERGES_SQL);
  db.exec(MIGRATE_CLARIFICATION_DELIVERY_LEDGER_SQL);

  db.exec(MIGRATE_SOURCE_DOCUMENTS_SQL);
  db.exec(MIGRATE_AUDIT_LOG_TABLE_SQL);
  db.exec(MIGRATE_AUDITOR_TABLES_SQL);
  if (addColumnIfMissing(db, 'clarification_requests', 'proposer_session_id', 'TEXT'))
    applied.push('clarification_requests.proposer_session_id');

  applied.push(...migrateClarificationSameFragments(db));

  db.exec(MIGRATE_ENTITY_NEGATIONS_SQL);
  db.exec(MIGRATE_READ_LOG_SQL);
  for (const [column, definition] of [
    ['request_id', 'TEXT'],
    ['result_json', 'TEXT'],
    ['result_rows', 'INTEGER'],
    ['result_bytes', 'INTEGER'],
    ['run_id', 'INTEGER'],
  ] as const) {
    if (addColumnIfMissing(db, 'chronicle_read_log', column, definition)) applied.push(`chronicle_read_log.${column}`);
    else skipped.push(`chronicle_read_log.${column}`);
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_read_log_request
       ON chronicle_read_log(request_id) WHERE request_id IS NOT NULL`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_read_log_run ON chronicle_read_log(run_id) WHERE run_id IS NOT NULL`);

  db.exec(MIGRATE_AGENT_TRACES_SQL);

  if (addColumnIfMissing(db, 'agent_traces', 'cost_usd', 'REAL')) applied.push('agent_traces.cost_usd');
  else skipped.push('agent_traces.cost_usd');
  if (addColumnIfMissing(db, 'agent_traces', 'usage_json', 'TEXT')) applied.push('agent_traces.usage_json');
  else skipped.push('agent_traces.usage_json');

  applied.push(...migrateEntityHanziAliases(db, 'backfill-hanzi'));

  applied.push(...applyStatementSchema(db, (table, col, decl) => addColumnIfMissing(db, table, col, decl)));
  applyCheckAnswerSchema(db);
  applied.push(...removeLegacyFormat(db, nowIso()));
  applied.push(...removeOldChecks(db));
  applyCheckSuspectSchema(db);
  applied.push(...rejudgeWithContext(db));

  return { applied, skipped };
}

function tableHasColumn(db: Database, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function addColumnIfMissing(db: Database, table: string, column: string, typeDef: string): boolean {
  if (tableHasColumn(db, table, column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef};`);
  return true;
}

export const SEMANTIC_INTEGRITY_FLAGS = ['wrong_direction', 'conflicting_multi_edge', 'duplicate'] as const;

function migrateClarificationDedup(db: Database): string[] {
  const dupes = db
    .prepare(
      `SELECT request_type, question, source_fragment_ids, COUNT(*) AS c
         FROM clarification_requests
        WHERE status IN ('open','asked')
        GROUP BY request_type, question, source_fragment_ids
       HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ request_type: string; question: string; source_fragment_ids: string; c: number }>;
  if (dupes.length === 0) return [];

  const migrationTs = nowIso();
  db.exec('BEGIN');
  try {
    const collapsed = db
      .prepare(
        `SELECT dup.id AS id, keepers.keep_id AS keep_id,
                json_object(
                  'id', dup.id,
                  'request_type', dup.request_type,
                  'risk_level', dup.risk_level,
                  'question', dup.question,
                  'context', dup.context,
                  'source_fragment_ids', dup.source_fragment_ids,
                  'related_entity_ids', dup.related_entity_ids,
                  'status', dup.status,
                  'created_at', dup.created_at,
                  'last_asked_at', dup.last_asked_at,
                  'next_ask_after', dup.next_ask_after,
                  'asked_count', dup.asked_count,
                  'resolved_at', dup.resolved_at,
                  'resolution_fragment_id', dup.resolution_fragment_id,
                  'resolution_note', dup.resolution_note
                ) AS old_values
           FROM clarification_requests dup
           JOIN (
             SELECT request_type, question, source_fragment_ids, MIN(id) AS keep_id
               FROM clarification_requests
              WHERE status IN ('open','asked')
              GROUP BY request_type, question, source_fragment_ids
             HAVING COUNT(*) > 1
           ) keepers
             ON dup.request_type = keepers.request_type
            AND dup.question = keepers.question
            AND dup.source_fragment_ids = keepers.source_fragment_ids
          WHERE dup.status IN ('open','asked')
            AND dup.id <> keepers.keep_id`,
      )
      .all() as Array<{ id: number; keep_id: number; old_values: string }>;

    const upd = db.prepare(
      `UPDATE clarification_requests
          SET status = 'dismissed',
              resolved_at = $ts,
              resolution_note = 'deduplicated during clarification migration; kept request #' || $keep_id
        WHERE id = $id`,
    );
    const insertAudit = db.prepare(
      `INSERT INTO audit_log (actor, action, table_name, row_id, reason, old_values, new_values)
       VALUES ('chronicle-db-migrate', 'UPDATE', 'clarification_requests', $row_id, 'deduplicate-clarification-migration', $old, $new)`,
    );
    const fetchNew = db.prepare(`SELECT * FROM clarification_requests WHERE id = $id`);

    for (const row of collapsed) {
      upd.run({ ts: migrationTs, keep_id: row.keep_id, id: row.id });
      const after = fetchNew.get({ id: row.id });
      insertAudit.run({
        row_id: String(row.id),
        old: row.old_values,
        new: JSON.stringify(after),
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return [`clarification dedup (${dupes.length} groups collapsed)`];
}

function migrateClarificationSameFragments(db: Database): string[] {
  type ActiveRow = {
    id: number;
    request_type: string;
    source_fragment_ids: string | null;
    related_entity_ids: string | null;
    related_targets: string | null;
    status: string;
    asked_count: number;
    last_asked_at: string | null;
    next_ask_after: string | null;
    proposer_session_id: string | null;
    context: string | null;
    resolution_note: string | null;
  };
  const active = db
    .prepare(
      `SELECT id, request_type, source_fragment_ids, related_entity_ids,
              related_targets, status, asked_count, last_asked_at, next_ask_after, proposer_session_id, context, resolution_note
         FROM clarification_requests
        WHERE status IN ('open','asked')
        ORDER BY id`,
    )
    .all() as ActiveRow[];

  const answered = (r: ActiveRow) => holdsPanelAnswer(r.resolution_note);
  const survivors: ActiveRow[] = [];
  const folded: Array<{ dup: ActiveRow; keep: ActiveRow }> = [];
  for (const row of active) {
    const at = survivors.findIndex((k) => sameClarificationScope(k, row));
    if (at < 0) {
      survivors.push(row);
      continue;
    }
    const keep = survivors[at];
    if (answered(row)) {
      if (!answered(keep) && keep.proposer_session_id) {
        folded.push({ dup: keep, keep: row });
        survivors[at] = row;
      } else survivors.push(row);
    } else if (row.proposer_session_id) folded.push({ dup: row, keep });
    else survivors.push(row);
  }

  const ts = nowIso();
  const snapshot = db.prepare('SELECT * FROM clarification_requests WHERE id = $id');
  const dismiss = db.prepare(
    `UPDATE clarification_requests
        SET status = 'dismissed', resolved_at = $ts,
            resolution_note = 'deduplicated: same type and source fragments; kept request #' || $keep_id
      WHERE id = $id AND status IN ('open','asked')`,
  );
  const inherit = db.prepare(
    `UPDATE clarification_requests
        SET status = 'asked', asked_count = $asked_count, last_asked_at = $last_asked_at, next_ask_after = $next_ask_after
      WHERE id = $id AND status = 'open'`,
  );
  const setContext = db.prepare('UPDATE clarification_requests SET context = $context WHERE id = $id');
  const audit = db.prepare(
    `INSERT INTO audit_log (actor, action, table_name, row_id, reason, old_values, new_values)
     VALUES ('chronicle-db-migrate', 'UPDATE', 'clarification_requests', $row_id, $reason, $old, $new)`,
  );
  const changes: string[] = [];
  db.transaction(() => {
    for (const { dup, keep } of folded) {
      const merged = mergeClarificationContext(keep.context, dup.context);
      if (merged === null) continue;
      if (merged.changed) {
        const before = snapshot.get({ id: keep.id });
        setContext.run({ id: keep.id, context: merged.value });
        keep.context = merged.value;
        audit.run({
          row_id: String(keep.id),
          reason: 'deduplicate-clarification-same-fragments: kept request takes over context of #' + dup.id,
          old: JSON.stringify(before),
          new: JSON.stringify(snapshot.get({ id: keep.id })),
        });
      }
      if (keep.status === 'open' && dup.status === 'asked') {
        const before = snapshot.get({ id: keep.id });
        inherit.run({
          id: keep.id,
          asked_count: dup.asked_count,
          last_asked_at: dup.last_asked_at,
          next_ask_after: dup.next_ask_after,
        });
        audit.run({
          row_id: String(keep.id),
          reason: 'deduplicate-clarification-same-fragments: kept request inherits asked state of #' + dup.id,
          old: JSON.stringify(before),
          new: JSON.stringify(snapshot.get({ id: keep.id })),
        });
        keep.status = 'asked';
      }
      const before = snapshot.get({ id: dup.id });
      dismiss.run({ id: dup.id, keep_id: keep.id, ts });
      audit.run({
        row_id: String(dup.id),
        reason: 'deduplicate-clarification-same-fragments',
        old: JSON.stringify(before),
        new: JSON.stringify(snapshot.get({ id: dup.id })),
      });
      changes.push(`#${dup.id}->#${keep.id}`);
    }
  })();
  return changes.length === 0
    ? []
    : [`clarification same-fragment dedup (${changes.length} closed: ${changes.join(', ')})`];
}

function migrateEntityHanziAliases(db: Database, actor: string): string[] {
  let rows: Array<{ id: number; canonical_name: string; display_name: string; aliases: string | null }>;
  try {
    rows = db
      .prepare(`SELECT id, canonical_name, display_name, aliases FROM entities WHERE merged_into IS NULL`)
      .all() as typeof rows;
  } catch (err) {
    return [`hanzi-alias backfill skipped: ${err instanceof Error ? err.message : String(err)}`];
  }
  let count = 0;
  for (const r of rows) {
    const existing = parseStringArray(r.aliases);
    const adds = foldedAliasAdditions(r.canonical_name, r.display_name, existing);
    if (adds.length === 0) continue;
    try {
      const next = JSON.stringify([...existing, ...adds]);
      db.prepare(`UPDATE entities SET aliases = $a WHERE id = $id`).run({ a: next, id: r.id });
      writeAudit(db, actor, {
        action: 'UPDATE',
        tableName: 'entities',
        rowId: String(r.id),
        reason: 'backfill 繁简 normalized alias',
        oldValues: JSON.stringify({ aliases: r.aliases }),
        newValues: JSON.stringify({ aliases: next }),
      });
      count += 1;
    } catch (err) {
      console.warn(
        `migrateEntityHanziAliases: skipping entity#${r.id} — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return count > 0 ? [`hanzi-alias backfill (${count} entities)`] : [];
}

const INIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  aliases TEXT,
  first_mentioned TEXT,
  last_updated TEXT,
  -- SQLite allows ADD COLUMN with REFERENCES only when the default is NULL.
  merged_into INTEGER DEFAULT NULL REFERENCES entities(id),
  UNIQUE(type, canonical_name)
);

CREATE TABLE IF NOT EXISTS fragments (
  id INTEGER PRIMARY KEY,
  raw_text TEXT NOT NULL,
  source_message_ids TEXT,
  conversation_date TEXT,
  is_self INTEGER DEFAULT 0,
  is_hearsay INTEGER DEFAULT 0,
  is_archival INTEGER DEFAULT 0,
  is_ai_generated INTEGER DEFAULT 0,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS pending_topics (
  id INTEGER PRIMARY KEY,
  topic TEXT NOT NULL,
  context TEXT,
  source_fragment_id INTEGER REFERENCES fragments(id),
  related_entity_ids TEXT,
  status TEXT DEFAULT 'pending',
  priority TEXT DEFAULT 'normal',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_fragment_id INTEGER REFERENCES fragments(id),
  conversation_date TEXT
);

CREATE TABLE IF NOT EXISTS clarification_requests (
  id INTEGER PRIMARY KEY,
  request_type TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  source_fragment_ids TEXT NOT NULL,
  related_entity_ids TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  last_asked_at TEXT,
  next_ask_after TEXT,
  asked_count INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  resolution_fragment_id INTEGER REFERENCES fragments(id),
  resolution_note TEXT
);

CREATE TABLE IF NOT EXISTS source_documents (
  id INTEGER PRIMARY KEY,
  title TEXT,
  author TEXT,
  publication TEXT,
  original_date TEXT,
  document_type TEXT NOT NULL,
  raw_content TEXT NOT NULL,
  summary TEXT,
  url TEXT,
  related_entity_ids TEXT,
  source_fragment_id INTEGER REFERENCES fragments(id),
  metadata TEXT,
  created_at TEXT NOT NULL,
  conversation_date TEXT
);



CREATE TABLE IF NOT EXISTS compiler_runs (
  id INTEGER PRIMARY KEY,
  run_at TEXT NOT NULL,
  scan_range TEXT,
  fragments_processed INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  reasoning TEXT NOT NULL DEFAULT '',
  created_request_ids TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  transcript_path TEXT
);

CREATE INDEX IF NOT EXISTS idx_fragments_is_self ON fragments(is_self);
CREATE INDEX IF NOT EXISTS idx_fragments_is_hearsay ON fragments(is_hearsay);
CREATE INDEX IF NOT EXISTS idx_fragments_is_archival ON fragments(is_archival);
CREATE INDEX IF NOT EXISTS idx_fragments_is_ai_generated ON fragments(is_ai_generated);
CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_topics(status);
CREATE INDEX IF NOT EXISTS idx_clarification_status ON clarification_requests(status, next_ask_after);
CREATE INDEX IF NOT EXISTS idx_clarification_risk ON clarification_requests(risk_level, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clarification_active_unique
  ON clarification_requests(request_type, question, source_fragment_ids)
  WHERE status IN ('open','asked');
CREATE INDEX IF NOT EXISTS idx_source_docs_type ON source_documents(document_type);
CREATE INDEX IF NOT EXISTS idx_source_docs_date ON source_documents(original_date);
CREATE INDEX IF NOT EXISTS idx_compiler_runs_time ON compiler_runs(run_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  reason TEXT,
  old_values TEXT,
  new_values TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_table_row ON audit_log(table_name, row_id);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor);

CREATE TABLE IF NOT EXISTS agent_traces (
  id INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  message_id_in TEXT,
  message_id_out TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  outcome TEXT,
  error_message TEXT,
  grounding_query TEXT,
  grounding_entity_ids TEXT,
  grounding_payload TEXT,
  grounding_payload_bytes INTEGER,
  model_id TEXT,
  raw_prompt TEXT,
  raw_response TEXT,
  tool_calls TEXT,
  sdk_events TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  -- cost_usd: the SDK's total_cost_usd for claude; a price-table estimate for
  -- codex, whose protocol reports no USD.
  cost_usd REAL,
  usage_json TEXT,
  latency_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_traces_session_time ON agent_traces(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_actor_time ON agent_traces(actor, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_outcome_time ON agent_traces(outcome, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS agent_traces_fts USING fts5(
  turn_id UNINDEXED,
  grounding_query,
  raw_prompt,
  raw_response,
  content=agent_traces, content_rowid=id
);

CREATE TRIGGER IF NOT EXISTS agent_traces_ai AFTER INSERT ON agent_traces BEGIN
  INSERT INTO agent_traces_fts(rowid, turn_id, grounding_query, raw_prompt, raw_response)
  VALUES (new.id, new.turn_id, new.grounding_query, new.raw_prompt, new.raw_response);
END;

CREATE TRIGGER IF NOT EXISTS agent_traces_au AFTER UPDATE ON agent_traces BEGIN
  INSERT INTO agent_traces_fts(agent_traces_fts, rowid, turn_id, grounding_query, raw_prompt, raw_response)
  VALUES('delete', old.id, old.turn_id, old.grounding_query, old.raw_prompt, old.raw_response);
  INSERT INTO agent_traces_fts(rowid, turn_id, grounding_query, raw_prompt, raw_response)
  VALUES (new.id, new.turn_id, new.grounding_query, new.raw_prompt, new.raw_response);
END;

`;

const INIT_ANCHOR_INSERT_SQL = `
INSERT OR IGNORE INTO entities (id, type, canonical_name, display_name, aliases, first_mentioned, last_updated)
  VALUES (1, 'person', '我', '我', '["我","自己"]', datetime('now'), datetime('now'));
`;

const MIGRATE_PENDING_TOPICS_SQL = `
CREATE TABLE IF NOT EXISTS pending_topics (
  id INTEGER PRIMARY KEY,
  topic TEXT NOT NULL,
  context TEXT,
  source_fragment_id INTEGER REFERENCES fragments(id),
  related_entity_ids TEXT,
  status TEXT DEFAULT 'pending',
  priority TEXT DEFAULT 'normal',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_fragment_id INTEGER REFERENCES fragments(id),
  conversation_date TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_topics(status);
`;

const MIGRATE_CLARIFICATION_REQUESTS_SQL = `
CREATE TABLE IF NOT EXISTS clarification_requests (
  id INTEGER PRIMARY KEY,
  request_type TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  source_fragment_ids TEXT NOT NULL,
  related_entity_ids TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  last_asked_at TEXT,
  next_ask_after TEXT,
  asked_count INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  resolution_fragment_id INTEGER REFERENCES fragments(id),
  resolution_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_clarification_status ON clarification_requests(status, next_ask_after);
CREATE INDEX IF NOT EXISTS idx_clarification_risk ON clarification_requests(risk_level, created_at);
`;

const MIGRATE_AUDIT_LOG_SQL = `
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  reason TEXT,
  old_values TEXT,
  new_values TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_table_row ON audit_log(table_name, row_id);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor);
`;

const MIGRATE_CLARIFICATION_UNIQUE_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_clarification_active_unique
  ON clarification_requests(request_type, question, source_fragment_ids)
  WHERE status IN ('open','asked');
`;

const MIGRATE_FRAGMENT_CLAIMS_SQL = `
CREATE TABLE IF NOT EXISTS fragment_claims (
  fragment_id INTEGER PRIMARY KEY REFERENCES fragments(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fragment_claims_session ON fragment_claims(session_id);
CREATE INDEX IF NOT EXISTS idx_fragment_claims_lease ON fragment_claims(lease_expires_at);
`;

const MIGRATE_SOURCE_DOCUMENTS_SQL = `
CREATE TABLE IF NOT EXISTS source_documents (
  id INTEGER PRIMARY KEY,
  title TEXT,
  author TEXT,
  publication TEXT,
  original_date TEXT,
  document_type TEXT NOT NULL,
  raw_content TEXT NOT NULL,
  summary TEXT,
  url TEXT,
  related_entity_ids TEXT,
  source_fragment_id INTEGER REFERENCES fragments(id),
  metadata TEXT,
  created_at TEXT NOT NULL,
  conversation_date TEXT
);
CREATE INDEX IF NOT EXISTS idx_source_docs_type ON source_documents(document_type);
CREATE INDEX IF NOT EXISTS idx_source_docs_date ON source_documents(original_date);
CREATE INDEX IF NOT EXISTS idx_source_docs_pub ON source_documents(publication);
`;

const MIGRATE_AUDIT_LOG_TABLE_SQL = MIGRATE_AUDIT_LOG_SQL;

const MIGRATE_AUDITOR_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS compiler_runs (
  id INTEGER PRIMARY KEY,
  run_at TEXT NOT NULL,
  scan_range TEXT,
  fragments_processed INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  reasoning TEXT NOT NULL DEFAULT '',
  created_request_ids TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  transcript_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_compiler_runs_time ON compiler_runs(run_at DESC);
`;

const MIGRATE_AGENT_TRACES_SQL = `
CREATE TABLE IF NOT EXISTS agent_traces (
  id INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  message_id_in TEXT,
  message_id_out TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  outcome TEXT,
  error_message TEXT,
  grounding_query TEXT,
  grounding_entity_ids TEXT,
  grounding_payload TEXT,
  grounding_payload_bytes INTEGER,
  model_id TEXT,
  raw_prompt TEXT,
  raw_response TEXT,
  tool_calls TEXT,
  sdk_events TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  -- cost_usd: the SDK's total_cost_usd for claude; a price-table estimate for
  -- codex, whose protocol reports no USD.
  cost_usd REAL,
  usage_json TEXT,
  latency_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_traces_session_time ON agent_traces(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_actor_time ON agent_traces(actor, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_outcome_time ON agent_traces(outcome, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS agent_traces_fts USING fts5(
  turn_id UNINDEXED,
  grounding_query,
  raw_prompt,
  raw_response,
  content=agent_traces, content_rowid=id
);

CREATE TRIGGER IF NOT EXISTS agent_traces_ai AFTER INSERT ON agent_traces BEGIN
  INSERT INTO agent_traces_fts(rowid, turn_id, grounding_query, raw_prompt, raw_response)
  VALUES (new.id, new.turn_id, new.grounding_query, new.raw_prompt, new.raw_response);
END;

CREATE TRIGGER IF NOT EXISTS agent_traces_au AFTER UPDATE ON agent_traces BEGIN
  INSERT INTO agent_traces_fts(agent_traces_fts, rowid, turn_id, grounding_query, raw_prompt, raw_response)
  VALUES('delete', old.id, old.turn_id, old.grounding_query, old.raw_prompt, old.raw_response);
  INSERT INTO agent_traces_fts(rowid, turn_id, grounding_query, raw_prompt, raw_response)
  VALUES (new.id, new.turn_id, new.grounding_query, new.raw_prompt, new.raw_response);
END;
`;

const MIGRATE_ENTITY_NEGATIONS_SQL = `
CREATE TABLE IF NOT EXISTS entity_negations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  variants TEXT,
  reason TEXT NOT NULL,
  source_entity_id INTEGER,
  created_at TEXT NOT NULL,
  removed_at TEXT,
  removed_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_entity_negations_name ON entity_negations(name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entity_negations_active
  ON entity_negations(name) WHERE removed_at IS NULL;
`;

const MIGRATE_READ_LOG_SQL = `
CREATE TABLE IF NOT EXISTS chronicle_read_log (
  id INTEGER PRIMARY KEY,
  timestamp TEXT NOT NULL,
  agent_group_id TEXT,
  session_id TEXT,
  request_id TEXT,
  op TEXT NOT NULL,
  argv TEXT,
  ok INTEGER NOT NULL,
  duration_ms INTEGER,
  error TEXT,
  result_json TEXT,
  result_rows INTEGER,
  result_bytes INTEGER
);
CREATE INDEX IF NOT EXISTS idx_read_log_time ON chronicle_read_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_read_log_session ON chronicle_read_log(session_id, timestamp);
`;

const MIGRATE_ENTITY_MERGES_SQL = `
CREATE TABLE IF NOT EXISTS entity_merges (
  id INTEGER PRIMARY KEY,
  merged_entity_id INTEGER NOT NULL REFERENCES entities(id),
  canonical_entity_id INTEGER NOT NULL REFERENCES entities(id),
  repointed TEXT,
  dropped TEXT,
  folded_aliases TEXT,
  actor TEXT NOT NULL,
  reason TEXT,
  merged_at TEXT NOT NULL,
  reversed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_entity_merges_merged ON entity_merges(merged_entity_id);
CREATE INDEX IF NOT EXISTS idx_entities_merged_into ON entities(merged_into);
`;

const MIGRATE_CLARIFICATION_DELIVERY_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS clarification_delivery_ledger (
  operation_id TEXT NOT NULL,
  request_id INTEGER NOT NULL REFERENCES clarification_requests(id),
  session_id TEXT NOT NULL,
  outbound_message_id TEXT NOT NULL,
  message_text TEXT NOT NULL,
  platform_id TEXT,
  channel_type TEXT,
  thread_id TEXT,
  question_hash TEXT NOT NULL,
  expected_asked_count INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  marked_at TEXT,
  last_error TEXT,
  PRIMARY KEY (operation_id, request_id),
  UNIQUE (outbound_message_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_clarification_delivery_pending ON clarification_delivery_ledger(state, session_id);
`;
