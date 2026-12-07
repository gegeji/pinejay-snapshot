import type Database from 'better-sqlite3';

import {
  billedInput,
  diffUsageSnapshots,
  dominantDeltaModel,
  isEmptySnapshot,
  snapshotHasSplit,
  type UsageCounters,
  type UsageSnapshot,
} from '../contracts/shared/usage-cumulative.js';
import type { HistoryEvidence } from './usage-history-evidence.js';

export const USAGE_CORRECTION_VERSION = 1;

const CORRECTION_CODEX_PRICES: ReadonlyArray<{ prefix: string; input: number; cacheRead: number; output: number }> = [
  { prefix: 'gpt-6.1-sol', input: 2.0, cacheRead: 0.1, output: 10.0 },
  { prefix: 'gpt-6-astra', input: 10.0, cacheRead: 1.0, output: 50.0 },
];

export type CorrectionAction = 'delta' | 'reset' | 'duplicate' | 'priced';

export interface UsageCorrectionResult {
  version: number;
  scanned: number;
  corrected: number;
  resets: number;
  duplicates: number;
  priced: number;
  alreadyCorrected: number;
  ungroupable: number;
  ownTurns: number;
  noEvidence: number;
  ambiguous: number;
  unreadable: number;
}

interface ParentRow {
  id: number;
  usage_uuid: string;
  agent_group_id: string;
  created_at: string;
  session_id: string;
  provider: string | null;
  model_id: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
}

interface ChildRow {
  model_id: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
}

type OriginalParent = Omit<ParentRow, 'id' | 'agent_group_id' | 'created_at' | 'session_id' | 'provider'>;

export function ensureUsageCorrectionsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_turn_corrections (
      usage_uuid           TEXT NOT NULL,
      version              INTEGER NOT NULL,
      action               TEXT NOT NULL,
      original_json        TEXT NOT NULL,
      original_models_json TEXT NOT NULL,
      corrected_at         TEXT NOT NULL,
      PRIMARY KEY (usage_uuid, version)
    )
  `);
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

function countersFromChild(c: ChildRow): UsageCounters {
  const cacheRead = c.cache_read_tokens ?? 0;
  const cacheWrite = c.cache_write_tokens ?? 0;
  return {
    input: Math.max(0, (c.tokens_in ?? 0) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: c.tokens_out ?? 0,
    costUsd: c.cost_usd,
  };
}

function snapshotOf(parent: OriginalParent, children: ChildRow[]): UsageSnapshot {
  const cacheRead = parent.cache_read_tokens ?? 0;
  const cacheWrite = parent.cache_write_tokens ?? 0;
  return {
    models: Object.fromEntries(children.map((c) => [c.model_id, countersFromChild(c)])),
    total: {
      input: Math.max(0, (parent.tokens_in ?? 0) - cacheRead - cacheWrite),
      cacheRead,
      cacheWrite,
      output: parent.tokens_out ?? 0,
      costUsd: parent.cost_usd,
    },
  };
}

function keepNull<T>(original: unknown, value: T): T | null {
  return original === null || original === undefined ? null : value;
}

function codexEstimate(row: ParentRow): number | null {
  if (!row.model_id || row.tokens_in === null || row.tokens_out === null) return null;
  let card: (typeof CORRECTION_CODEX_PRICES)[number] | null = null;
  for (const candidate of CORRECTION_CODEX_PRICES) {
    if (row.model_id.startsWith(candidate.prefix) && (!card || candidate.prefix.length > card.prefix.length)) {
      card = candidate;
    }
  }
  if (!card) return null;
  const cached = Math.min(row.cache_read_tokens ?? 0, row.tokens_in);
  return ((row.tokens_in - cached) * card.input + cached * card.cacheRead + row.tokens_out * card.output) / 1_000_000;
}

export function legacyClaudeRowCount(db: Database.Database): number {
  const legacyOnly = hasColumn(db, 'usage_turns', 'provider_session_id') ? 'AND provider_session_id IS NULL' : '';
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM usage_turns WHERE provider = 'claude' ${legacyOnly}`).get() as { n: number }
  ).n;
}

export function correctUsageHistory(
  db: Database.Database,
  opts: { now?: string; evidence?: HistoryEvidence | null } = {},
): UsageCorrectionResult {
  ensureUsageCorrectionsTable(db);
  const now = opts.now ?? new Date().toISOString();
  const version = USAGE_CORRECTION_VERSION;
  const result: UsageCorrectionResult = {
    version,
    scanned: 0,
    corrected: 0,
    resets: 0,
    duplicates: 0,
    priced: 0,
    alreadyCorrected: 0,
    ungroupable: 0,
    ownTurns: 0,
    noEvidence: 0,
    ambiguous: 0,
    unreadable: 0,
  };
  const evidence = opts.evidence ?? null;

  const legacyOnly = hasColumn(db, 'usage_turns', 'provider_session_id') ? 'AND provider_session_id IS NULL' : '';
  const parents = db
    .prepare(
      `SELECT id, usage_uuid, agent_group_id, created_at, session_id, provider, model_id, tokens_in, tokens_out,
              cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated
         FROM usage_turns
        WHERE provider = 'claude' ${legacyOnly}
        ORDER BY agent_group_id, session_id, created_at, usage_uuid`,
    )
    .all() as ParentRow[];
  const childStmt = db.prepare(
    `SELECT model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd
       FROM usage_turn_models WHERE usage_uuid = ? ORDER BY model_id`,
  );
  const originals = new Map<string, { parent: OriginalParent; children: ChildRow[] }>();
  for (const row of db
    .prepare(`SELECT usage_uuid, original_json, original_models_json FROM usage_turn_corrections WHERE version = ?`)
    .iterate(version) as IterableIterator<{
    usage_uuid: string;
    original_json: string;
    original_models_json: string;
  }>) {
    originals.set(row.usage_uuid, {
      parent: JSON.parse(row.original_json) as OriginalParent,
      children: JSON.parse(row.original_models_json) as ChildRow[],
    });
  }

  const record = db.prepare(
    `INSERT INTO usage_turn_corrections
       (usage_uuid, version, action, original_json, original_models_json, corrected_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const updateParent = db.prepare(
    `UPDATE usage_turns
        SET model_id = @model_id, tokens_in = @tokens_in, tokens_out = @tokens_out,
            cache_read_tokens = @cache_read_tokens, cache_write_tokens = @cache_write_tokens,
            cost_usd = @cost_usd, cost_estimated = @cost_estimated
      WHERE usage_uuid = @usage_uuid`,
  );
  const deleteChildren = db.prepare(`DELETE FROM usage_turn_models WHERE usage_uuid = ?`);
  const insertChild = db.prepare(
    `INSERT INTO usage_turn_models
       (usage_uuid, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES (@usage_uuid, @model_id, @tokens_in, @tokens_out, @cache_read_tokens, @cache_write_tokens, @cost_usd)`,
  );

  let session: string | null = null;
  let previousSegment: string | null = null;
  for (const row of parents) {
    if (!row.session_id) {
      result.ungroupable += 1;
      continue;
    }
    const sessionKey = `${row.agent_group_id}\u0000${row.session_id}`;
    if (sessionKey !== session) {
      session = sessionKey;
      previousSegment = null;
    }
    const prior = originals.get(row.usage_uuid);
    const originalParent: OriginalParent = prior?.parent ?? {
      usage_uuid: row.usage_uuid,
      model_id: row.model_id,
      tokens_in: row.tokens_in,
      tokens_out: row.tokens_out,
      cache_read_tokens: row.cache_read_tokens,
      cache_write_tokens: row.cache_write_tokens,
      cost_usd: row.cost_usd,
      cost_estimated: row.cost_estimated,
    };
    const originalChildren = prior?.children ?? (childStmt.all(row.usage_uuid) as ChildRow[]);
    const snapshot = snapshotOf(originalParent, originalChildren);
    if (isEmptySnapshot(snapshot)) continue;
    const baseline = evidence
      ? evidence({ agentGroupId: row.agent_group_id, sessionId: row.session_id, createdAt: row.created_at })
      : ({ kind: 'unknown', reason: 'no-record' } as const);
    const segment = baseline.kind === 'unknown' ? null : `${baseline.transcript}#${baseline.baselinePosition}`;
    const sameSegment = segment !== null && segment === previousSegment;
    previousSegment = segment;
    if (prior) {
      result.alreadyCorrected += 1;
      continue;
    }
    result.scanned += 1;
    if (baseline.kind === 'unknown') {
      if (baseline.reason === 'unreadable') result.unreadable += 1;
      else result.noEvidence += 1;
      continue;
    }
    if (sameSegment) {
      result.ambiguous += 1;
      continue;
    }
    if (baseline.kind === 'none' || !baseline.snapshot) {
      result.ownTurns += 1;
      continue;
    }
    const base = baseline.snapshot;
    const delta = diffUsageSnapshots(base, snapshot, { split: snapshotHasSplit(base) ? base : null });
    if (delta.reset) {
      result.resets += 1;
      continue;
    }
    const action: CorrectionAction = delta.zero ? 'duplicate' : 'delta';
    const t = delta.total;
    record.run(row.usage_uuid, version, action, JSON.stringify(originalParent), JSON.stringify(originalChildren), now);
    updateParent.run({
      usage_uuid: row.usage_uuid,
      model_id: originalChildren.length > 0 ? (dominantDeltaModel(delta.models) ?? row.model_id) : row.model_id,
      tokens_in: keepNull(originalParent.tokens_in, billedInput(t)),
      tokens_out: keepNull(originalParent.tokens_out, t.output),
      cache_read_tokens: keepNull(originalParent.cache_read_tokens, t.cacheRead),
      cache_write_tokens: keepNull(originalParent.cache_write_tokens, t.cacheWrite),
      cost_usd: keepNull(originalParent.cost_usd, t.costUsd ?? 0),
      cost_estimated: originalParent.cost_estimated,
    });
    if (originalChildren.length > 0) {
      deleteChildren.run(row.usage_uuid);
      for (const child of originalChildren) {
        const c = delta.models[child.model_id] ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 };
        insertChild.run({
          usage_uuid: row.usage_uuid,
          model_id: child.model_id,
          tokens_in: keepNull(child.tokens_in, billedInput(c)),
          tokens_out: keepNull(child.tokens_out, c.output),
          cache_read_tokens: keepNull(child.cache_read_tokens, c.cacheRead),
          cache_write_tokens: keepNull(child.cache_write_tokens, c.cacheWrite),
          cost_usd: keepNull(child.cost_usd, c.costUsd ?? 0),
        });
      }
    }
    result.corrected += 1;
    if (action === 'duplicate') result.duplicates += 1;
  }

  const unpriced = db
    .prepare(
      `SELECT id, usage_uuid, created_at, session_id, provider, model_id, tokens_in, tokens_out,
              cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated
         FROM usage_turns t
        WHERE provider = 'codex' AND cost_usd IS NULL
          AND NOT EXISTS (SELECT 1 FROM usage_turn_corrections c WHERE c.usage_uuid = t.usage_uuid AND c.version = ?)`,
    )
    .all(version) as ParentRow[];
  const setCost = db.prepare(`UPDATE usage_turns SET cost_usd = ?, cost_estimated = 1 WHERE usage_uuid = ?`);
  for (const row of unpriced) {
    const cost = codexEstimate(row);
    if (cost === null) continue;
    const original: OriginalParent = {
      usage_uuid: row.usage_uuid,
      model_id: row.model_id,
      tokens_in: row.tokens_in,
      tokens_out: row.tokens_out,
      cache_read_tokens: row.cache_read_tokens,
      cache_write_tokens: row.cache_write_tokens,
      cost_usd: row.cost_usd,
      cost_estimated: row.cost_estimated,
    };
    record.run(row.usage_uuid, version, 'priced', JSON.stringify(original), '[]', now);
    setCost.run(cost, row.usage_uuid);
    result.priced += 1;
  }
  return result;
}

export function rollbackUsageCorrection(db: Database.Database, version: number = USAGE_CORRECTION_VERSION): number {
  ensureUsageCorrectionsTable(db);
  const rows = db
    .prepare(
      `SELECT usage_uuid, action, original_json, original_models_json FROM usage_turn_corrections WHERE version = ?`,
    )
    .all(version) as Array<{ usage_uuid: string; action: string; original_json: string; original_models_json: string }>;
  const restoreParent = db.prepare(
    `UPDATE usage_turns
        SET model_id = @model_id, tokens_in = @tokens_in, tokens_out = @tokens_out,
            cache_read_tokens = @cache_read_tokens, cache_write_tokens = @cache_write_tokens,
            cost_usd = @cost_usd, cost_estimated = @cost_estimated
      WHERE usage_uuid = @usage_uuid`,
  );
  const deleteChildren = db.prepare(`DELETE FROM usage_turn_models WHERE usage_uuid = ?`);
  const insertChild = db.prepare(
    `INSERT INTO usage_turn_models
       (usage_uuid, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES (@usage_uuid, @model_id, @tokens_in, @tokens_out, @cache_read_tokens, @cache_write_tokens, @cost_usd)`,
  );
  for (const row of rows) {
    const parent = JSON.parse(row.original_json) as OriginalParent;
    restoreParent.run({ ...parent, usage_uuid: row.usage_uuid });
    if (row.action !== 'priced') {
      deleteChildren.run(row.usage_uuid);
      for (const child of JSON.parse(row.original_models_json) as ChildRow[]) {
        insertChild.run({ usage_uuid: row.usage_uuid, ...child });
      }
    }
  }
  db.prepare(`DELETE FROM usage_turn_corrections WHERE version = ?`).run(version);
  return rows.length;
}

export interface UsageGroupDayTotal {
  agentGroupId: string;
  day: string;
  provider: string | null;
  turns: number;
  tokens: number;
  costUsd: number;
}

export function usageTotalsByGroupDay(db: Database.Database): UsageGroupDayTotal[] {
  return (
    db
      .prepare(
        `SELECT agent_group_id, strftime('%Y-%m-%d', created_at, '+8 hours') AS day, provider,
                COUNT(*) AS turns,
                COALESCE(SUM(tokens_in), 0) + COALESCE(SUM(tokens_out), 0) AS tokens,
                COALESCE(SUM(cost_usd), 0) AS cost_usd
           FROM usage_turns
          GROUP BY agent_group_id, day, provider
          ORDER BY agent_group_id, day, provider`,
      )
      .all() as Array<{
      agent_group_id: string;
      day: string;
      provider: string | null;
      turns: number;
      tokens: number;
      cost_usd: number;
    }>
  ).map((r) => ({
    agentGroupId: r.agent_group_id,
    day: r.day,
    provider: r.provider,
    turns: r.turns,
    tokens: r.tokens,
    costUsd: r.cost_usd,
  }));
}

export interface ParentChildMismatch {
  usageUuid: string;
  parentTokens: number;
  childTokens: number;
  parentCostUsd: number;
  childCostUsd: number;
}

export function parentChildMismatches(db: Database.Database, tolerance = 1e-6): ParentChildMismatch[] {
  return (
    db
      .prepare(
        `SELECT t.usage_uuid,
                COALESCE(t.tokens_in, 0) + COALESCE(t.tokens_out, 0) AS parent_tokens,
                SUM(COALESCE(m.tokens_in, 0) + COALESCE(m.tokens_out, 0)) AS child_tokens,
                COALESCE(t.cost_usd, 0) AS parent_cost,
                SUM(COALESCE(m.cost_usd, 0)) AS child_cost
           FROM usage_turns t
           JOIN usage_turn_models m ON m.usage_uuid = t.usage_uuid
          GROUP BY t.usage_uuid
         HAVING parent_tokens != child_tokens OR ABS(parent_cost - child_cost) > ?`,
      )
      .all(tolerance) as Array<{
      usage_uuid: string;
      parent_tokens: number;
      child_tokens: number;
      parent_cost: number;
      child_cost: number;
    }>
  ).map((r) => ({
    usageUuid: r.usage_uuid,
    parentTokens: r.parent_tokens,
    childTokens: r.child_tokens,
    parentCostUsd: r.parent_cost,
    childCostUsd: r.child_cost,
  }));
}
