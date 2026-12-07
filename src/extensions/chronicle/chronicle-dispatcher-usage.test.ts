import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';

import {
  dispatchChronicleCommandScoped,
  RECORD_USAGE_OP,
  type WithChronicleInboundDb,
} from './host/chronicle-dispatcher.js';
import { closeDb, getDb } from '../../shared/db/index.js';
import { installOutboundKinds } from '../../core/delivery/delivery-extension-kinds.js';
import { USAGE_RECORD_KIND } from '../../shared/contracts/shared/usage-record.js';
import { usageRecordOutboundKind } from '../../core/delivery/delivery-usage-record.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let inDb: Database.Database;
const ctx = {
  agentGroupId: 'chronicle_agent',
  sessionId: 'sess-host',
  attempts: 0,
  scheduleRetry: () => Promise.reject(new Error('record-usage never schedules a retry')),
};
const withInboundDb: WithChronicleInboundDb = (fn) => Promise.resolve(fn(inDb));

function seedDelivered(db: Database.Database): void {
  db.exec(`
    CREATE TABLE delivered (
      message_out_id      TEXT PRIMARY KEY,
      platform_message_id TEXT,
      status              TEXT NOT NULL DEFAULT 'delivered',
      delivered_at        TEXT NOT NULL,
      attempts            INTEGER NOT NULL DEFAULT 0,
      next_attempt_at     TEXT,
      last_attempt_at     TEXT,
      last_error          TEXT
    );
  `);
}

function recordUsageMsg(id: string, row: Record<string, unknown>) {
  return {
    id,
    kind: 'chronicle_command',
    content: JSON.stringify({ op: RECORD_USAGE_OP, argv: [JSON.stringify(row)], actor: 'usage-recorder' }),
  };
}

function baseRow(overrides: Record<string, unknown> = {}) {
  return {
    usage_uuid: 'uu-1',
    created_at: '2026-07-02T00:00:00.000Z',
    agent_group_id: 'EVIL-container-claim',
    session_id: 'evil-sess',
    turn_id: 'turn-1',
    kind: 'chat',
    channel: 'telegram',
    provider: 'claude',
    model_id: 'claude-opus-4',
    tokens_in: 100,
    tokens_out: 40,
    cost_usd: 0.02,
    cost_estimated: 0,
    usage_json: '{"provider":"claude"}',
    ...overrides,
  };
}

function deliveredStatus(id: string): string | undefined {
  return (inDb.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(id) as { status: string })?.status;
}

beforeEach(() => {
  initMigratedTestDb();
  inDb = new Database(':memory:');
  seedDelivered(inDb);
});

afterEach(() => {
  inDb.close();
  closeDb();
});

describe('chronicle-dispatcher record-usage interceptor', () => {
  it('writes the ledger row and marks the outbound row delivered', async () => {
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-1', baseRow()), ctx, withInboundDb);

    const row = getDb().prepare('SELECT * FROM usage_turns WHERE usage_uuid = ?').get('uu-1') as
      Record<string, unknown> | undefined;
    expect(row).toBeDefined();
    expect(row?.provider).toBe('claude');
    expect(row?.tokens_in).toBe(100);
    expect(deliveredStatus('msg-1')).toBe('delivered');
  });

  it('overrides the container-self-reported group/session with the drain ctx (anti-spoof)', async () => {
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-1', baseRow()), ctx, withInboundDb);
    const row = getDb()
      .prepare('SELECT agent_group_id, session_id FROM usage_turns WHERE usage_uuid = ?')
      .get('uu-1') as {
      agent_group_id: string;
      session_id: string;
    };
    expect(row.agent_group_id).toBe('chronicle_agent');
    expect(row.session_id).toBe('sess-host');
  });

  it('never reaches chronicleWriter — the row lands in usage_turns, not agent_traces/audit_log', async () => {
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-1', baseRow()), ctx, withInboundDb);
    const usageCount = (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
    expect(usageCount).toBe(1);
  });

  it('is idempotent on usage_uuid — a re-delivered row inserts once', async () => {
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-1', baseRow()), ctx, withInboundDb);
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-2', baseRow({ tokens_in: 999 })), ctx, withInboundDb);
    const rows = getDb().prepare('SELECT tokens_in FROM usage_turns WHERE usage_uuid = ?').all('uu-1') as Array<{
      tokens_in: number;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens_in).toBe(100);
    expect(deliveredStatus('msg-2')).toBe('delivered');
  });

  it('stores cumulative Claude snapshots as per-turn deltas and settles a zero delta', async () => {
    const opus = (cacheRead: number, cost: number) => ({
      'claude-opus-4': { inputTokens: 10, cacheReadInputTokens: cacheRead, outputTokens: 5, costUSD: cost },
    });
    const snapshot = (uuid: string, cacheRead: number, cost: number, previous: [number, number] | null) =>
      baseRow({
        usage_uuid: uuid,
        tokens_in: 10 + cacheRead,
        tokens_out: 5,
        cost_usd: cost,
        provider_session_id: 'sdk-1',
        cumulative: 1,
        usage_json: JSON.stringify({
          provider: 'claude',
          costUsd: cost,
          breakdown: [
            { key: 'input_tokens', label: 'Input', value: 10 },
            { key: 'cache_read_input_tokens', label: 'Cache read', value: cacheRead },
            { key: 'output_tokens', label: 'Output', value: 5 },
          ],
          rawUsage: { modelUsage: opus(cacheRead, cost) },
          cumulativeBaseline: previous
            ? { source: 'previous-result', costUsd: previous[1], models: opus(...previous), tokensSinceSplit: null }
            : { source: 'none', costUsd: null, models: {}, tokensSinceSplit: null },
        }),
      });
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-1', snapshot('s1', 1000, 0.2, null)), ctx, withInboundDb);
    await dispatchChronicleCommandScoped(
      recordUsageMsg('msg-2', { ...snapshot('s2', 3000, 0.5, [1000, 0.2]), created_at: '2026-07-02T01:00:00.000Z' }),
      ctx,
      withInboundDb,
    );
    await dispatchChronicleCommandScoped(
      recordUsageMsg('msg-3', { ...snapshot('s3', 3000, 0.5, [3000, 0.5]), created_at: '2026-07-02T02:00:00.000Z' }),
      ctx,
      withInboundDb,
    );
    const rows = getDb()
      .prepare('SELECT usage_uuid, cache_read_tokens, cost_usd FROM usage_turns ORDER BY created_at')
      .all() as Array<{ usage_uuid: string; cache_read_tokens: number; cost_usd: number }>;
    expect(rows.map((r) => [r.usage_uuid, r.cache_read_tokens])).toEqual([
      ['s1', 1000],
      ['s2', 2000],
    ]);
    expect(rows[1].cost_usd).toBeCloseTo(0.3, 9);
    expect(deliveredStatus('msg-3')).toBe('delivered');
  });

  it('cancels a malformed row (missing usage_uuid) and writes nothing', async () => {
    const row = baseRow();
    delete (row as Record<string, unknown>).usage_uuid;
    await dispatchChronicleCommandScoped(recordUsageMsg('msg-bad', row), ctx, withInboundDb);
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
    expect(count).toBe(0);
    expect(deliveredStatus('msg-bad')).toBe('cancelled');
  });
});

describe('usage_record outbound kind', () => {
  const usageRecord = (id: string, row: Record<string, unknown>) => ({
    id,
    kind: USAGE_RECORD_KIND,
    content: JSON.stringify(row),
  });

  it('is settled by the core with the drain identity, like the legacy record-usage row', async () => {
    await usageRecordOutboundKind.handle(usageRecord('msg-1', baseRow()), ctx, withInboundDb);
    const row = getDb()
      .prepare('SELECT agent_group_id, session_id, tokens_in FROM usage_turns WHERE usage_uuid = ?')
      .get('uu-1') as { agent_group_id: string; session_id: string; tokens_in: number };
    expect(row).toEqual({ agent_group_id: 'chronicle_agent', session_id: 'sess-host', tokens_in: 100 });
    expect(deliveredStatus('msg-1')).toBe('delivered');
  });

  it('cancels a malformed row with the same reason prefix', async () => {
    await usageRecordOutboundKind.handle(usageRecord('msg-bad', { created_at: 'x' }), ctx, withInboundDb);
    expect(deliveredStatus('msg-bad')).toBe('cancelled');
    const reason = (
      inDb.prepare('SELECT last_error FROM delivered WHERE message_out_id = ?').get('msg-bad') as {
        last_error: string;
      }
    ).last_error;
    expect(reason).toMatch(/^record-usage-malformed: missing-usage_uuid/);
  });

  it('belongs to the core: an extension cannot claim the kind', () => {
    expect(() => installOutboundKinds([{ kind: USAGE_RECORD_KIND, handle: async () => {} }])).toThrow(
      'Duplicate outbound kind: usage_record',
    );
    installOutboundKinds([]);
  });
});
