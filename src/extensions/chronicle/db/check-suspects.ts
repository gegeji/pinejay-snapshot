import type { Database } from 'better-sqlite3';
import { createHash } from 'node:crypto';

export const CHECK_SUSPECTS_SQL = `
CREATE TABLE IF NOT EXISTS check_suspects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  rule TEXT,
  tier INTEGER NOT NULL DEFAULT 2,
  fragment_id INTEGER,
  statement_ids TEXT NOT NULL DEFAULT '[]',
  entity_ids TEXT NOT NULL DEFAULT '[]',
  aspect TEXT NOT NULL,
  note TEXT NOT NULL,
  basis TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  lease_until TEXT,
  proposal TEXT,
  review TEXT,
  error TEXT,
  request_id INTEGER,
  answer_id INTEGER,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_check_suspects_basis ON check_suspects(basis);
CREATE INDEX IF NOT EXISTS idx_check_suspects_state ON check_suspects(state, tier, id);
CREATE INDEX IF NOT EXISTS idx_check_suspects_request ON check_suspects(request_id);
CREATE INDEX IF NOT EXISTS idx_check_suspects_settled ON check_suspects(settled_at);
CREATE TABLE IF NOT EXISTS check_coverage (
  kind TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  basis TEXT,
  wanted_at TEXT,
  checked_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  ok_count INTEGER NOT NULL DEFAULT 0,
  suspect_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, target_id)
);
CREATE TABLE IF NOT EXISTS check_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stage TEXT NOT NULL,
  target TEXT NOT NULL,
  model TEXT NOT NULL,
  tier INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  max_idle_ms INTEGER,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_check_calls_started ON check_calls(started_at);
`;

export function applyCheckSuspectSchema(db: Database): void {
  db.exec(CHECK_SUSPECTS_SQL);
}

export const SUSPECT_SOURCES = ['rule', 'screen', 'sample', 'entity'] as const;
export type SuspectSource = (typeof SUSPECT_SOURCES)[number];
export const SUSPECT_STATES = [
  'open',
  'working',
  'review',
  'held',
  'cleared',
  'fixed',
  'asked',
  'stale',
  'failed',
] as const;
export type SuspectState = (typeof SUSPECT_STATES)[number];
export const SETTLED_STATES: readonly SuspectState[] = ['cleared', 'fixed', 'asked', 'stale', 'failed'];
export const TIER_MANUAL = 0;
export const TIER_NEW = 1;
export const TIER_BACKLOG = 2;
export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = [5 * 60_000, 30 * 60_000, 120 * 60_000] as const;
export const LEASE_MS = 25 * 60_000;
export const NEW_FRAGMENT_MS = 24 * 60 * 60_000;

const TRANSIENT_ERROR = new RegExp(
  [
    String.raw`\(rate_limit\)`,
    String.raw`rate.?limit`,
    'usage limit',
    String.raw`hit your [^.]{0,20}limit`,
    'temporarily limiting',
    'outlets exhausted',
    'overloaded',
    String.raw`exceeded your (?:current )?quota`,
    'insufficient_quota',
    'quota exceeded',
    'credit balance is too low',
    String.raw`\b(?:HTTP|status|code)[ :=]*(?:429|502|503|504|529)\b`,
    String.raw`\b(?:429|502|503|504|529) (?:Too Many Requests|Bad Gateway|Service Unavailable|Gateway Timeout)`,
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENOTFOUND',
    'socket hang up',
    'fetch failed',
  ].join('|'),
  'i',
);

/**
 * Whether an error message says a model channel is out of quota or briefly unreachable. Status codes count only
 * next to an HTTP word, so a statement number inside a plan error never matches.
 */
export function isTransientError(err: unknown): boolean {
  return TRANSIENT_ERROR.test(err instanceof Error ? err.message : String(err));
}

export interface SuspectRow {
  id: number;
  source: SuspectSource;
  rule: string | null;
  tier: number;
  fragment_id: number | null;
  statement_ids: string;
  entity_ids: string;
  aspect: string;
  note: string;
  basis: string;
  state: SuspectState;
  attempts: number;
  next_try_at: string | null;
  lease_until: string | null;
  proposal: string | null;
  review: string | null;
  error: string | null;
  request_id: number | null;
  answer_id: number | null;
  created_at: string;
  settled_at: string | null;
}

export interface NewSuspect {
  source: SuspectSource;
  rule?: string | null;
  tier: number;
  fragmentId?: number | null;
  statementIds: number[];
  entityIds?: number[];
  aspect: string;
  note: string;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const ids = (raw: string | null | undefined): number[] => {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
};

function statementFingerprint(db: Database, statementIds: number[]): unknown[] {
  if (statementIds.length === 0) return [];
  return db
    .prepare(
      `SELECT id, content, subject_id, object_id, holder_id, valid_from, valid_to, time_text, hedged, retracted_at
         FROM statements WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY id`,
    )
    .all(JSON.stringify(statementIds));
}

export function suspectBasis(db: Database, s: Pick<NewSuspect, 'rule' | 'statementIds' | 'entityIds'>): string {
  const statements = [...new Set(s.statementIds)].sort((a, b) => a - b);
  const entities = [...new Set(s.entityIds ?? [])].sort((a, b) => a - b);
  const parts = [s.rule ?? 'model', statements, entities, statementFingerprint(db, statements)];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function addSuspects(db: Database, items: readonly NewSuspect[], now = Date.now()): number[] {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO check_suspects
       (source, rule, tier, fragment_id, statement_ids, entity_ids, aspect, note, basis, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  );
  const added: number[] = [];
  for (const s of items) {
    if (s.statementIds.length === 0 && (s.entityIds ?? []).length === 0) continue;
    const r = insert.run(
      s.source,
      s.rule ?? null,
      s.tier,
      s.fragmentId ?? null,
      JSON.stringify([...new Set(s.statementIds)]),
      JSON.stringify([...new Set(s.entityIds ?? [])]),
      s.aspect.slice(0, 40),
      s.note.slice(0, 600),
      suspectBasis(db, s),
      iso(now),
    );
    if (r.changes > 0) added.push(Number(r.lastInsertRowid));
  }
  return added;
}

export function suspectRow(db: Database, id: number): SuspectRow | null {
  return (db.prepare('SELECT * FROM check_suspects WHERE id = ?').get(id) as SuspectRow | undefined) ?? null;
}

export function recoverLeases(db: Database, now = Date.now()): number {
  return db
    .prepare(
      `UPDATE check_suspects SET state = CASE WHEN proposal IS NULL THEN 'open' ELSE 'review' END, lease_until = NULL
        WHERE state = 'working' AND lease_until < ?`,
    )
    .run(iso(now)).changes;
}

export function claimSuspect(
  db: Database,
  state: 'open' | 'review',
  tier: number,
  now = Date.now(),
): SuspectRow | null {
  const at = iso(now);
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT * FROM check_suspects WHERE state = ? AND (next_try_at IS NULL OR next_try_at <= ?) AND tier = ?
          ORDER BY id LIMIT 1`,
      )
      .get(state, at, tier) as SuspectRow | undefined;
    if (!row) return null;
    db.prepare(`UPDATE check_suspects SET state = 'working', lease_until = ? WHERE id = ?`).run(
      iso(now + LEASE_MS),
      row.id,
    );
    return { ...row, state: 'working' as const };
  })();
}

export interface SuspectUpdate {
  state: SuspectState;
  proposal?: unknown;
  review?: unknown;
  error?: string | null;
  requestId?: number | null;
  answerId?: number | null;
}

export function settleSuspect(db: Database, id: number, u: SuspectUpdate, now = Date.now()): void {
  const settled = (SETTLED_STATES as readonly string[]).includes(u.state);
  db.prepare(
    `UPDATE check_suspects SET state = @state, lease_until = NULL,
        proposal = CASE WHEN @hasProposal THEN @proposal ELSE proposal END,
        review = CASE WHEN @hasReview THEN @review ELSE review END,
        error = CASE WHEN @hasError THEN @error ELSE error END,
        request_id = COALESCE(@requestId, request_id),
        answer_id = COALESCE(@answerId, answer_id),
        settled_at = CASE WHEN @settled THEN @at ELSE NULL END
      WHERE id = @id`,
  ).run({
    id,
    state: u.state,
    hasProposal: u.proposal !== undefined ? 1 : 0,
    proposal: u.proposal === undefined ? null : JSON.stringify(u.proposal),
    hasReview: u.review !== undefined ? 1 : 0,
    review: u.review === undefined ? null : JSON.stringify(u.review),
    hasError: u.error !== undefined ? 1 : 0,
    error: u.error ?? null,
    requestId: u.requestId ?? null,
    answerId: u.answerId ?? null,
    settled: settled ? 1 : 0,
    at: iso(now),
  });
}

export function failSuspect(
  db: Database,
  id: number,
  backTo: 'open' | 'review',
  error: string,
  now = Date.now(),
): 'retry' | 'failed' {
  const row = suspectRow(db, id);
  const attempts = (row?.attempts ?? 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    db.prepare(
      `UPDATE check_suspects SET state = 'failed', attempts = ?, error = ?, lease_until = NULL, settled_at = ? WHERE id = ?`,
    ).run(attempts, error.slice(0, 1000), iso(now), id);
    return 'failed';
  }
  db.prepare(
    `UPDATE check_suspects SET state = ?, attempts = ?, error = ?, lease_until = NULL, next_try_at = ? WHERE id = ?`,
  ).run(backTo, attempts, error.slice(0, 1000), iso(now + RETRY_AFTER_MS[attempts - 1]!), id);
  return 'retry';
}

/** Put a suspect back after its model channel was unavailable; the attempt does not count against it. */
export function deferSuspect(db: Database, id: number, backTo: 'open' | 'review', error: string, until: number): void {
  db.prepare(`UPDATE check_suspects SET state = ?, error = ?, lease_until = NULL, next_try_at = ? WHERE id = ?`).run(
    backTo,
    error.slice(0, 1000),
    iso(until),
    id,
  );
}

export function releaseHeld(db: Database): number {
  return db.prepare(`UPDATE check_suspects SET state = 'review' WHERE state = 'held'`).run().changes;
}

export type CoverageKind = 'fragment' | 'entity';

export interface CoverageTarget {
  targetId: number;
  basis: string;
  tier: number;
}

const FRAGMENT_BASIS_SQL = `
  SELECT f.id AS target_id, f.created_at, chronicle_sha256(group_concat(s.id)) AS basis
    FROM fragments f
    JOIN (SELECT id, fragment_id FROM statements WHERE retracted_at IS NULL ORDER BY fragment_id, id) s
      ON s.fragment_id = f.id
   GROUP BY f.id`;

const ENTITY_BASIS_SQL = `
  SELECT e.entity_id AS target_id, NULL AS created_at, chronicle_sha256(group_concat(e.id)) AS basis
    FROM (SELECT subject_id AS entity_id, id FROM statements WHERE retracted_at IS NULL
          UNION SELECT object_id, id FROM statements WHERE retracted_at IS NULL AND object_id IS NOT NULL
          ORDER BY 1, 2) e
    JOIN entities x ON x.id = e.entity_id AND x.merged_into IS NULL AND x.id <> 1
   GROUP BY e.entity_id
  HAVING COUNT(*) >= ?`;

export const ENTITY_MIN_STATEMENTS = 3;
export const ENTITY_MAX_STATEMENTS = 120;

export function dueTargets(
  db: Database,
  kind: CoverageKind,
  maxTier: number,
  limit: number,
  now = Date.now(),
): CoverageTarget[] {
  const at = iso(now);
  const newSince = iso(now - NEW_FRAGMENT_MS);
  const sql = kind === 'fragment' ? FRAGMENT_BASIS_SQL : ENTITY_BASIS_SQL;
  const params = kind === 'fragment' ? [] : [ENTITY_MIN_STATEMENTS];
  const rows = db
    .prepare(
      `WITH cur AS (${sql})
       SELECT cur.target_id, cur.basis,
              CASE WHEN c.wanted_at IS NOT NULL THEN 0
                   WHEN cur.created_at IS NOT NULL AND cur.created_at >= ? THEN 1 ELSE 2 END AS tier
         FROM cur LEFT JOIN check_coverage c ON c.kind = ? AND c.target_id = cur.target_id
        WHERE (c.target_id IS NULL OR c.basis IS NOT cur.basis OR c.wanted_at IS NOT NULL)
          AND (c.next_try_at IS NULL OR c.next_try_at <= ?)
          AND (c.attempts IS NULL OR c.attempts < ?)
        ORDER BY tier, cur.target_id DESC`,
    )
    .all(...params, newSince, kind, at, MAX_ATTEMPTS) as Array<{ target_id: number; basis: string; tier: number }>;
  return rows
    .filter((r) => r.tier <= maxTier)
    .slice(0, limit)
    .map((r) => ({ targetId: r.target_id, basis: r.basis, tier: r.tier }));
}

export function coverageTotals(db: Database, kind: CoverageKind): { covered: number; total: number } {
  const sql = kind === 'fragment' ? FRAGMENT_BASIS_SQL : ENTITY_BASIS_SQL;
  const params = kind === 'fragment' ? [] : [ENTITY_MIN_STATEMENTS];
  return db
    .prepare(
      `WITH cur AS (${sql})
       SELECT COUNT(*) AS total,
              SUM(CASE WHEN c.basis = cur.basis AND c.wanted_at IS NULL THEN 1 ELSE 0 END) AS covered
         FROM cur LEFT JOIN check_coverage c ON c.kind = ? AND c.target_id = cur.target_id`,
    )
    .get(...params, kind) as { covered: number; total: number };
}

export function markCovered(
  db: Database,
  kind: CoverageKind,
  targetId: number,
  basis: string,
  counts: { ok: number; suspects: number },
  now = Date.now(),
): void {
  db.prepare(
    `INSERT INTO check_coverage (kind, target_id, basis, checked_at, ok_count, suspect_count)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind, target_id) DO UPDATE SET basis = excluded.basis, checked_at = excluded.checked_at,
       ok_count = excluded.ok_count, suspect_count = excluded.suspect_count, wanted_at = NULL,
       attempts = 0, next_try_at = NULL`,
  ).run(kind, targetId, basis, iso(now), counts.ok, counts.suspects);
}

export function failCoverage(db: Database, kind: CoverageKind, targetId: number, now = Date.now()): number {
  db.prepare(
    `INSERT INTO check_coverage (kind, target_id, attempts) VALUES (?, ?, 0)
     ON CONFLICT(kind, target_id) DO NOTHING`,
  ).run(kind, targetId);
  const attempts =
    (
      db.prepare('SELECT attempts FROM check_coverage WHERE kind = ? AND target_id = ?').get(kind, targetId) as {
        attempts: number;
      }
    ).attempts + 1;
  db.prepare('UPDATE check_coverage SET attempts = ?, next_try_at = ? WHERE kind = ? AND target_id = ?').run(
    attempts,
    iso(now + RETRY_AFTER_MS[Math.min(attempts, RETRY_AFTER_MS.length) - 1]!),
    kind,
    targetId,
  );
  return attempts;
}

/** Retry a fragment or entity after its model channel was unavailable, without counting an attempt. */
export function deferCoverage(db: Database, kind: CoverageKind, targetId: number, until: number): void {
  db.prepare(
    `INSERT INTO check_coverage (kind, target_id, next_try_at) VALUES (?, ?, ?)
     ON CONFLICT(kind, target_id) DO UPDATE SET next_try_at = excluded.next_try_at`,
  ).run(kind, targetId, iso(until));
}

export function requestRecheck(db: Database, fragmentIds: readonly number[], now = Date.now()): number {
  const stmt = db.prepare(
    `INSERT INTO check_coverage (kind, target_id, wanted_at) VALUES ('fragment', ?, ?)
     ON CONFLICT(kind, target_id) DO UPDATE SET wanted_at = excluded.wanted_at, attempts = 0, next_try_at = NULL`,
  );
  let n = 0;
  for (const id of new Set(fragmentIds))
    if (db.prepare('SELECT 1 FROM fragments WHERE id = ?').get(id)) n += stmt.run(id, iso(now)).changes;
  return n;
}

export interface CallRecord {
  stage: 'screen' | 'entity' | 'propose' | 'review';
  target: string;
  model: string;
  tier: number;
  startedAt: number;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  maxIdleMs: number | null;
  ok: boolean;
  error: string | null;
}

export function recordCall(db: Database, c: CallRecord): void {
  db.prepare(
    `INSERT INTO check_calls (stage, target, model, tier, started_at, duration_ms, input_tokens, output_tokens,
       reasoning_tokens, max_idle_ms, ok, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    c.stage,
    c.target,
    c.model,
    c.tier,
    iso(c.startedAt),
    c.durationMs,
    c.inputTokens,
    c.outputTokens,
    c.reasoningTokens,
    c.maxIdleMs,
    c.ok ? 1 : 0,
    c.error?.slice(0, 1000) ?? null,
  );
}

export function localDayBounds(now: Date): { from: string; to: string; hour: number } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { from: iso(start.getTime()), to: iso(end.getTime()), hour: now.getHours() };
}

export interface Budget {
  limit: number;
  usedToday: number;
  releasedNow: number;
}

export function callBudget(db: Database, limit: number, now = new Date()): Budget {
  const { from, to, hour } = localDayBounds(now);
  const usedToday = (
    db.prepare('SELECT COUNT(*) AS n FROM check_calls WHERE started_at >= ? AND started_at < ?').get(from, to) as {
      n: number;
    }
  ).n;
  return { limit, usedToday, releasedNow: Math.floor((limit * (hour + 1)) / 24) };
}

export function budgetAllows(b: Budget, tier: number): boolean {
  if (b.limit <= 0 || b.usedToday >= b.limit) return false;
  return tier <= TIER_NEW || b.usedToday < b.releasedNow;
}

export const AUTOFIX_FIRST_BATCH = 10;
export const DEFAULT_AUTOFIX_DAILY = 30;
const AUTOFIX_MODE_KEY = 'check_autofix.mode';
const AUTOFIX_AFTER_KEY = 'check_autofix.first_batch_after';
export const AUTOFIX_MODES = ['off', 'first_batch', 'on'] as const;
export type AutofixMode = (typeof AUTOFIX_MODES)[number];

export interface AutofixState {
  mode: AutofixMode;
  envOff: boolean;
  firstBatchApplied: number;
  firstBatchLimit: number;
  today: number;
  dailyLimit: number;
  held: number;
  open: boolean;
}

function readSwitch(db: Database, key: string): string | null {
  try {
    return (
      (db.prepare('SELECT value FROM check_switches WHERE key = ?').get(key) as { value: string } | undefined)?.value ??
      null
    );
  } catch {
    return null;
  }
}

export function autofixState(
  db: Database,
  settings: { envOff: boolean; dailyLimit: number },
  now = new Date(),
): AutofixState {
  const stored = readSwitch(db, AUTOFIX_MODE_KEY);
  const mode: AutofixMode = settings.envOff
    ? 'off'
    : (AUTOFIX_MODES as readonly string[]).includes(stored ?? '')
      ? (stored as AutofixMode)
      : 'first_batch';
  const after = readSwitch(db, AUTOFIX_AFTER_KEY) ?? '';
  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  const firstBatchApplied = count(
    `SELECT COUNT(*) AS n FROM clarification_answers WHERE choice = 'autofix' AND applied_at >= ?`,
    after,
  );
  const { from, to } = localDayBounds(now);
  const today = count(
    `SELECT COUNT(*) AS n FROM clarification_answers WHERE choice = 'autofix' AND applied_at >= ? AND applied_at < ?`,
    from,
    to,
  );
  const held = count(`SELECT COUNT(*) AS n FROM check_suspects WHERE state = 'held'`);
  const open =
    mode !== 'off' && today < settings.dailyLimit && (mode === 'on' || firstBatchApplied < AUTOFIX_FIRST_BATCH);
  return {
    mode,
    envOff: settings.envOff,
    firstBatchApplied,
    firstBatchLimit: AUTOFIX_FIRST_BATCH,
    today,
    dailyLimit: settings.dailyLimit,
    held,
    open,
  };
}

export function setAutofixMode(db: Database, mode: string, actor: string, at: string): void {
  if (!(AUTOFIX_MODES as readonly string[]).includes(mode)) throw new Error(`mode must be ${AUTOFIX_MODES.join(', ')}`);
  const put = db.prepare(
    `INSERT INTO check_switches (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  );
  put.run(AUTOFIX_MODE_KEY, mode, at, actor);
  if (mode === 'first_batch') put.run(AUTOFIX_AFTER_KEY, at, at, actor);
}
