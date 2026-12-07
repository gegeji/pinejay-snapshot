import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export const WIKI_MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE pages (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    subtitle TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
    origin TEXT NOT NULL CHECK (origin IN ('agreed', 'requested', 'backfill', 'viewpoint')),
    backfilled INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    next_citation_number INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE sections (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id),
    position INTEGER NOT NULL,
    heading TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX sections_page ON sections(page_id, position);
  CREATE TABLE blocks (
    id TEXT PRIMARY KEY,
    section_id TEXT NOT NULL REFERENCES sections(id),
    position INTEGER NOT NULL,
    content TEXT NOT NULL,
    hand_edited INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    last_editor TEXT NOT NULL CHECK (last_editor IN ('soul', 'user'))
  );
  CREATE INDEX blocks_section ON blocks(section_id, position);
  CREATE TABLE block_versions (
    block_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    change_id TEXT NOT NULL,
    PRIMARY KEY (block_id, version)
  );
  CREATE TABLE changes (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id),
    section_id TEXT,
    at TEXT NOT NULL,
    summary TEXT NOT NULL,
    cause TEXT NOT NULL CHECK (cause IN ('discussion', 'suggestion', 'hand-edit', 'revert', 'create', 'backfill', 'viewpoint')),
    cause_ref TEXT NOT NULL,
    before_text TEXT,
    after_text TEXT
  );
  CREATE INDEX changes_page ON changes(page_id, at);
  CREATE TABLE citations (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id),
    number INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('library', 'conversation', 'web', 'unsourced')),
    title TEXT NOT NULL,
    locator TEXT NOT NULL,
    quoted TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'changed', 'missing')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (page_id, number)
  );
  CREATE INDEX citations_doc ON citations(kind, page_id);
  CREATE TABLE questions (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id),
    asked_on TEXT NOT NULL,
    question TEXT NOT NULL,
    answered INTEGER NOT NULL,
    answer TEXT,
    citation_ids TEXT NOT NULL DEFAULT '[]',
    origin TEXT NOT NULL CHECK (origin IN ('discussion', 'backfill', 'viewpoint')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE related (
    page_id TEXT NOT NULL REFERENCES pages(id),
    related_page_id TEXT NOT NULL REFERENCES pages(id),
    reason TEXT NOT NULL,
    PRIMARY KEY (page_id, related_page_id)
  );
  CREATE TABLE library_files (
    doc_id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    book TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('html', 'text')),
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    digest TEXT,
    title TEXT,
    indexed_digest TEXT
  );
  CREATE INDEX library_files_book ON library_files(book);
  CREATE VIRTUAL TABLE library_paragraphs USING fts5(doc_id UNINDEXED, n UNINDEXED, text, tokenize = 'trigram');
  `,
  `
  CREATE TABLE backfill_segments (
    segment_key TEXT PRIMARY KEY,
    agent_group_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    turn_from INTEGER NOT NULL,
    turn_to INTEGER NOT NULL,
    first_message_id TEXT NOT NULL,
    discussed_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'stopped')),
    trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'nightly')),
    attempts INTEGER NOT NULL DEFAULT 0,
    task_id TEXT UNIQUE,
    run_agent_group_id TEXT,
    run_session_id TEXT,
    queued_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    pages_created TEXT NOT NULL DEFAULT '[]',
    pages_updated TEXT NOT NULL DEFAULT '[]',
    error TEXT
  );
  CREATE INDEX backfill_segments_status ON backfill_segments(status, queued_at);
  `,
  `
  CREATE TABLE suggestions (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    page_id TEXT NOT NULL REFERENCES pages(id),
    kind TEXT NOT NULL CHECK (kind IN ('comment', 'find-source')),
    section_id TEXT,
    section_version INTEGER,
    block_id TEXT,
    quote TEXT NOT NULL,
    quote_start INTEGER,
    quote_end INTEGER,
    citation_id TEXT,
    comment TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('working', 'proposed', 'accepted', 'rejected', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    task_id TEXT UNIQUE,
    run_agent_group_id TEXT,
    run_session_id TEXT,
    started_at TEXT,
    error TEXT,
    note TEXT,
    last_request_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX suggestions_page ON suggestions(page_id, status);
  CREATE INDEX suggestions_status ON suggestions(status, started_at);
  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    suggestion_id TEXT NOT NULL REFERENCES suggestions(id),
    task_id TEXT NOT NULL,
    page_id TEXT NOT NULL REFERENCES pages(id),
    section_id TEXT,
    base_version INTEGER,
    heading TEXT,
    paragraphs TEXT,
    citation_id TEXT,
    replacement TEXT,
    before_text TEXT NOT NULL,
    after_text TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'accepted', 'rejected')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT
  );
  CREATE INDEX proposals_suggestion ON proposals(suggestion_id, created_at);
  `,
  `
  ALTER TABLE changes ADD COLUMN before_blocks TEXT;
  ALTER TABLE changes ADD COLUMN after_blocks TEXT;
  CREATE TABLE web_snapshots (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    final_url TEXT NOT NULL,
    title TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    digest TEXT NOT NULL,
    paragraphs TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    fetched_by TEXT NOT NULL
  );
  CREATE TABLE panel_writes (
    request_id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    target TEXT NOT NULL,
    result TEXT NOT NULL,
    at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE backfill_segments ADD COLUMN run_kind TEXT NOT NULL DEFAULT 'backfill'
    CHECK (run_kind IN ('backfill', 'supplement'));
  ALTER TABLE backfill_segments ADD COLUMN questions_cited TEXT NOT NULL DEFAULT '[]';
  `,
  `
  CREATE TABLE memory_exports (
    page_id TEXT PRIMARY KEY REFERENCES pages(id),
    memory_id TEXT,
    page_version INTEGER,
    status TEXT NOT NULL CHECK (status IN ('written', 'removed', 'failed')),
    failures INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    error TEXT,
    written_at TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE citations_rebuilt (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id),
    number INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('library', 'conversation', 'web', 'unsourced', 'external')),
    title TEXT NOT NULL,
    locator TEXT NOT NULL,
    quoted TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'changed', 'missing')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (page_id, number)
  );
  INSERT INTO citations_rebuilt (id, page_id, number, kind, title, locator, quoted, status, created_by, created_at)
    SELECT id, page_id, number, kind, title, locator, quoted, status, created_by, created_at FROM citations;
  DROP TABLE citations;
  ALTER TABLE citations_rebuilt RENAME TO citations;
  CREATE INDEX citations_doc ON citations(kind, page_id);
  CREATE TABLE ingest_tokens (
    id TEXT PRIMARY KEY,
    caller TEXT NOT NULL CHECK (caller IN ('lody')),
    label TEXT NOT NULL,
    secret_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    revoked_by TEXT,
    last_used_at TEXT
  );
  CREATE TABLE external_snapshots (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('lody')),
    session_id TEXT NOT NULL,
    workspace_id TEXT,
    version INTEGER NOT NULL,
    session_title TEXT NOT NULL,
    link TEXT NOT NULL,
    request_turn_id TEXT NOT NULL,
    request_text TEXT NOT NULL,
    request_at TEXT NOT NULL,
    submitted_at TEXT NOT NULL,
    UNIQUE (source, session_id, version)
  );
  CREATE TABLE external_turns (
    snapshot_id TEXT NOT NULL REFERENCES external_snapshots(id),
    position INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    source_index INTEGER,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, position)
  );
  CREATE TRIGGER external_snapshots_no_update BEFORE UPDATE ON external_snapshots
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  CREATE TRIGGER external_snapshots_no_delete BEFORE DELETE ON external_snapshots
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  CREATE TRIGGER external_turns_no_update BEFORE UPDATE ON external_turns
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  CREATE TRIGGER external_turns_no_delete BEFORE DELETE ON external_turns
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  -- INSERT OR REPLACE deletes the old row without firing delete triggers.
  CREATE TRIGGER external_snapshots_no_replace BEFORE INSERT ON external_snapshots
    WHEN EXISTS (SELECT 1 FROM external_snapshots WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  CREATE TRIGGER external_turns_no_replace BEFORE INSERT ON external_turns
    WHEN EXISTS (SELECT 1 FROM external_turns WHERE snapshot_id = NEW.snapshot_id AND position = NEW.position)
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  CREATE TABLE external_ingests (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    token_id TEXT NOT NULL REFERENCES ingest_tokens(id),
    snapshot_id TEXT NOT NULL REFERENCES external_snapshots(id),
    topic_hint TEXT NOT NULL,
    page_hint TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'stopped', 'reverted')),
    task_id TEXT UNIQUE,
    run_agent_group_id TEXT,
    run_session_id TEXT,
    queued_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    pages_created TEXT NOT NULL DEFAULT '[]',
    pages_updated TEXT NOT NULL DEFAULT '[]',
    questions_added TEXT NOT NULL DEFAULT '[]',
    error TEXT
  );
  CREATE INDEX external_ingests_status ON external_ingests(status, queued_at);
  `,
  `
  ALTER TABLE memory_exports ADD COLUMN parts INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE memory_exports ADD COLUMN failed_version INTEGER;
  `,
  `
  CREATE TABLE IF NOT EXISTS chronicle_handoffs (
    source_key TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    said_at TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('backfill', 'external', 'chat')),
    origin_ref TEXT NOT NULL,
    locator TEXT NOT NULL,
    note TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('held', 'released', 'written', 'dropped', 'revoked')),
    source_verified INTEGER NOT NULL DEFAULT 1,
    fragment_id INTEGER,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    written_at TEXT,
    revoked_at TEXT,
    retracted_at TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS chronicle_handoffs_status ON chronicle_handoffs(status, created_at);
  CREATE INDEX IF NOT EXISTS chronicle_handoffs_origin ON chronicle_handoffs(origin, origin_ref);
  `,
  `
  ALTER TABLE external_ingests ADD COLUMN chronicle_status TEXT
    CHECK (chronicle_status IN ('queued', 'running', 'done', 'failed', 'stopped'));
  ALTER TABLE external_ingests ADD COLUMN chronicle_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE external_ingests ADD COLUMN chronicle_task_id TEXT;
  ALTER TABLE external_ingests ADD COLUMN chronicle_run_session_id TEXT;
  ALTER TABLE external_ingests ADD COLUMN chronicle_queued_at TEXT;
  ALTER TABLE external_ingests ADD COLUMN chronicle_started_at TEXT;
  ALTER TABLE external_ingests ADD COLUMN chronicle_finished_at TEXT;
  ALTER TABLE external_ingests ADD COLUMN chronicle_error TEXT;
  CREATE UNIQUE INDEX external_ingests_chronicle_task ON external_ingests(chronicle_task_id);
  ALTER TABLE backfill_segments ADD COLUMN chronicle_status TEXT
    CHECK (chronicle_status IN ('queued', 'running', 'done', 'failed', 'stopped'));
  ALTER TABLE backfill_segments ADD COLUMN chronicle_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE backfill_segments ADD COLUMN chronicle_task_id TEXT;
  ALTER TABLE backfill_segments ADD COLUMN chronicle_run_session_id TEXT;
  ALTER TABLE backfill_segments ADD COLUMN chronicle_queued_at TEXT;
  ALTER TABLE backfill_segments ADD COLUMN chronicle_started_at TEXT;
  ALTER TABLE backfill_segments ADD COLUMN chronicle_finished_at TEXT;
  ALTER TABLE backfill_segments ADD COLUMN chronicle_error TEXT;
  CREATE UNIQUE INDEX backfill_segments_chronicle_task ON backfill_segments(chronicle_task_id);
  `,
  `
  CREATE TABLE IF NOT EXISTS page_entities (
    page_id TEXT NOT NULL REFERENCES pages(id),
    entity_id INTEGER NOT NULL,
    note TEXT NOT NULL,
    display_name TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (page_id, entity_id)
  );
  CREATE INDEX IF NOT EXISTS page_entities_entity ON page_entities(entity_id);
  ALTER TABLE memory_exports ADD COLUMN entities_digest TEXT;
  `,
  `
  CREATE TRIGGER external_snapshots_no_duplicate_version BEFORE INSERT ON external_snapshots
    WHEN EXISTS (SELECT 1 FROM external_snapshots
      WHERE source = NEW.source AND session_id = NEW.session_id AND version = NEW.version)
    BEGIN SELECT RAISE(ABORT, 'external snapshots are immutable'); END;
  `,
];

export function chronicleRunRunning(db: Database.Database): boolean {
  return !!(
    db.prepare(`SELECT 1 FROM external_ingests WHERE chronicle_status = 'running' LIMIT 1`).get() ??
    db.prepare(`SELECT 1 FROM backfill_segments WHERE chronicle_status = 'running' LIMIT 1`).get()
  );
}

export function openWikiDb(filePath: string): Database.Database {
  if (filePath !== ':memory:') fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    const current = db.pragma('user_version', { simple: true }) as number;
    for (let index = current; index < WIKI_MIGRATIONS.length; index += 1) {
      db.transaction(() => {
        db.exec(WIKI_MIGRATIONS[index]!);
        db.pragma(`user_version = ${index + 1}`);
      })();
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

let singleton: Database.Database | null = null;

export function startWikiDb(filePath: string): Database.Database {
  singleton ??= openWikiDb(filePath);
  return singleton;
}

export function wikiDb(): Database.Database {
  if (!singleton) throw new Error('Wiki database is not started');
  return singleton;
}

export function shutdownWikiDb(): void {
  singleton?.close();
  singleton = null;
}
