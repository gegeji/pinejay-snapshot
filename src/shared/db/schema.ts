export const LEARNING_TURN_AUTHORITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS learning_turn_authority (
  inbound_message_id TEXT PRIMARY KEY,
  inbound_seq        INTEGER NOT NULL,
  actor_user_id      TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_learning_turn_authority_seq
  ON learning_turn_authority(inbound_seq DESC);
`;

export const HOST_SENT_MESSAGES_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_sent_messages (
  id           TEXT PRIMARY KEY,
  seq          INTEGER NOT NULL UNIQUE,
  kind         TEXT NOT NULL,
  timestamp    TEXT NOT NULL,
  channel_type TEXT,
  platform_id  TEXT,
  thread_id    TEXT,
  content      TEXT NOT NULL
);
`;

export const INBOUND_SCHEMA = `
${HOST_SENT_MESSAGES_SCHEMA}
CREATE TABLE IF NOT EXISTS messages_in (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,
  kind           TEXT NOT NULL,
  timestamp      TEXT NOT NULL,
  status         TEXT DEFAULT 'pending',
  process_after  TEXT,
  recurrence     TEXT,
  series_id      TEXT,
  tries          INTEGER DEFAULT 0,
  trigger        INTEGER NOT NULL DEFAULT 1,
                 -- 0 = accumulated context (don't wake), 1 = wake agent
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  turn_id        TEXT,
  system_prompt_addendum TEXT,
  content        TEXT NOT NULL,
  -- Agent-to-agent rows: the session that emitted the triggering outbound;
  -- the reply routes back to it. NULL on channel-side inbound.
  source_session_id TEXT,
  on_wake        INTEGER NOT NULL DEFAULT 0
               -- 1 = only deliver on the container's first poll; a container
               -- past its first poll skips these rows.
);
CREATE INDEX IF NOT EXISTS idx_messages_in_series ON messages_in(series_id);
CREATE INDEX IF NOT EXISTS idx_messages_in_turn_id ON messages_in(turn_id);

${LEARNING_TURN_AUTHORITY_SCHEMA}

-- Host-written delivery outcomes for messages_out ids; outbound.db stays
-- container-owned.
CREATE TABLE IF NOT EXISTS delivered (
  message_out_id      TEXT PRIMARY KEY,
  platform_message_id TEXT,
  channel_type        TEXT,
  platform_id         TEXT,
  thread_id           TEXT,
  status              TEXT NOT NULL DEFAULT 'delivered',
  delivered_at        TEXT NOT NULL,
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_attempt_at     TEXT,
  last_attempt_at     TEXT,
  last_error          TEXT
);

CREATE TABLE IF NOT EXISTS delivery_parts (
  message_out_id      TEXT NOT NULL,
  part_key            TEXT NOT NULL,
  platform_message_id TEXT,
  sent_at             TEXT NOT NULL,
  PRIMARY KEY (message_out_id, part_key)
);

-- Host overwrites on every container wake and on demand; the container reads
-- it on every lookup, so changes apply mid-session.
CREATE TABLE IF NOT EXISTS destinations (
  name            TEXT PRIMARY KEY,
  display_name    TEXT,
  type            TEXT NOT NULL,   -- 'channel' | 'agent'
  channel_type    TEXT,
  platform_id     TEXT,
  agent_group_id  TEXT
);

-- Host overwrites on every container wake; the container uses it as the
-- destination of outbound messages that name none.
CREATE TABLE IF NOT EXISTS session_routing (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  channel_type TEXT,
  platform_id  TEXT,
  thread_id    TEXT
);

-- Host writes fetched URL bodies; the container reads them through the
-- read_prefetched_url MCP tool.
CREATE TABLE IF NOT EXISTS prefetched_content (
  url_hash      TEXT PRIMARY KEY,
  url           TEXT NOT NULL,
  title         TEXT,
  content_text  TEXT NOT NULL,
  source        TEXT NOT NULL,
  fetched_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prefetched_content_fetched_at
  ON prefetched_content(fetched_at);

-- Host writes; the container reads its session's queue read-only through
-- list_suggested_jobs.
CREATE TABLE IF NOT EXISTS suggested_jobs (
  id               TEXT PRIMARY KEY,
  blueprint_id     TEXT,
  prompt           TEXT NOT NULL,
  recurrence       TEXT NOT NULL,
  dedup_key        TEXT NOT NULL UNIQUE,
  status           TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | dismissed
  platform_id      TEXT,
  channel_type     TEXT,
  thread_id        TEXT,
  created_at       TEXT NOT NULL,
  resolved_at      TEXT,
  resolved_task_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_suggested_jobs_status ON suggested_jobs(status);
`;

export const OUTBOUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS messages_out (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,
  in_reply_to    TEXT,
  timestamp      TEXT NOT NULL,
  deliver_after  TEXT,
  recurrence     TEXT,
  kind           TEXT NOT NULL,
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  content        TEXT NOT NULL
);

-- Container writes processing status here instead of updating messages_in;
-- the host reads it. The container clears stale 'processing' rows on startup.
CREATE TABLE IF NOT EXISTS processing_ack (
  message_id     TEXT PRIMARY KEY,
  status         TEXT NOT NULL,
  status_changed TEXT NOT NULL,
  incarnation_id TEXT,
  -- 'network' | 'rate-limit' | 'capacity' when a status='crashed' ack came
  -- from a provider failure; NULL otherwise.
  crash_classification TEXT,
  -- The provider's own wording for that failure.
  crash_message TEXT
);

-- Key/value state owned by the container.
CREATE TABLE IF NOT EXISTS session_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Tool in flight: the container sets it on PreToolUse and clears it on
-- PostToolUse / PostToolUseFailure; the host reads it in the sweep.
CREATE TABLE IF NOT EXISTS container_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  current_tool             TEXT,
  tool_declared_timeout_ms INTEGER,
  tool_started_at          TEXT,
  updated_at               TEXT NOT NULL
);
`;
