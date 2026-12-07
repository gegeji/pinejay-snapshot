import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { _resetConnectionForTest, _setDbPathForTest, getReadonlyDb, getWritableDb } from './connection.js';
import { applyReadOp } from './dispatch.js';
import { applyInitSchema, applyMigrations } from './schema.js';
import {
  TRACES_OPS,
  TRACES_QUERY_OPS,
  completeTrace,
  insertTrace,
  queryTraces,
  setTraceTimeoutSetting,
  sweepTraces,
} from './traces.js';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), 'chronicle-traces-'));
  const dbPath = path.join(testDir, 'chronicle.db');
  _setDbPathForTest(dbPath);
  applyInitSchema(getWritableDb());
});

afterEach(() => {
  _resetConnectionForTest();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
  setTraceTimeoutSetting(() => undefined);
});

describe('insertTrace', () => {
  it('inserts an in_flight row with required + optional fields', () => {
    const result = insertTrace({
      turnId: 't-1',
      sessionId: 's-1',
      actor: '对话官',
      createdAt: '2026-05-27T10:00:00Z',
      messageIdIn: 'msg-in-1',
      groundingQuery: 'query about X',
      groundingEntityIds: '[1, 2]',
      groundingPayload: '{"k":"v"}',
      groundingPayloadBytes: 42,
      rawPrompt: 'system prompt body',
    });
    expect(result.message).toContain('turn_id=t-1');
    expect(result.message).toContain('in_flight');

    const row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-1') as Record<
      string,
      unknown
    >;
    expect(row.outcome).toBe('in_flight');
    expect(row.session_id).toBe('s-1');
    expect(row.actor).toBe('对话官');
    expect(row.created_at).toBe('2026-05-27T10:00:00Z');
    expect(row.message_id_in).toBe('msg-in-1');
    expect(row.grounding_query).toBe('query about X');
    expect(row.grounding_entity_ids).toBe('[1, 2]');
    expect(row.grounding_payload_bytes).toBe(42);
    expect(row.raw_prompt).toBe('system prompt body');
  });

  it('defaults optional fields to bash-equivalents (empty / [] / 0)', () => {
    insertTrace({
      turnId: 't-min',
      sessionId: 's-1',
      actor: '对话官',
      createdAt: '2026-05-27T10:00:00Z',
    });
    const row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-min') as Record<
      string,
      unknown
    >;
    expect(row.message_id_in).toBeNull();
    expect(row.grounding_query).toBe('');
    expect(row.grounding_entity_ids).toBe('[]');
    expect(row.grounding_payload).toBe('');
    expect(row.grounding_payload_bytes).toBe(0);
    expect(row.raw_prompt).toBe('');
  });

  it('throws on missing required keys', () => {
    expect(() => insertTrace({ turnId: '', sessionId: 's', actor: 'a', createdAt: '2026-01-01T00:00:00Z' })).toThrow(
      /turn_id/,
    );
  });

  it('does NOT write an audit_log row (telemetry — bash explicitly skips _audit)', () => {
    insertTrace({
      turnId: 't-no-audit',
      sessionId: 's-1',
      actor: '对话官',
      createdAt: '2026-05-27T10:00:00Z',
    });
    const cnt = getReadonlyDb()
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'agent_traces'`)
      .get() as { n: number };
    expect(cnt.n).toBe(0);
  });
});

describe('token-usage-accounting migration', () => {
  it('adds cost_usd and usage_json to a legacy agent_traces table, idempotently', () => {
    const db = getWritableDb();
    db.exec('DROP TRIGGER IF EXISTS agent_traces_ai');
    db.exec('DROP TRIGGER IF EXISTS agent_traces_au');
    db.exec('DROP TABLE IF EXISTS agent_traces_fts');
    db.exec('DROP TABLE IF EXISTS agent_traces');
    db.exec(`CREATE TABLE agent_traces (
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
      latency_ms INTEGER
    )`);
    const cols = (): string[] =>
      (db.prepare('PRAGMA table_info(agent_traces)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols()).not.toContain('cost_usd');
    expect(cols()).not.toContain('usage_json');

    applyMigrations(db);
    expect(cols()).toContain('cost_usd');
    expect(cols()).toContain('usage_json');

    expect(() => applyMigrations(db)).not.toThrow();
  });
});

describe('completeTrace', () => {
  it('updates only the fields present in the sparse payload', () => {
    insertTrace({ turnId: 't-c1', sessionId: 's-1', actor: '对话官', createdAt: '2026-05-27T10:00:00Z' });
    completeTrace({
      turnId: 't-c1',
      completedAt: '2026-05-27T10:00:05Z',
      outcome: 'completed',
      modelId: 'claude-opus-4-7',
      tokensIn: 1000,
      tokensOut: 200,
      latencyMs: 5000,
    });
    const row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-c1') as Record<
      string,
      unknown
    >;
    expect(row.outcome).toBe('completed');
    expect(row.completed_at).toBe('2026-05-27T10:00:05Z');
    expect(row.model_id).toBe('claude-opus-4-7');
    expect(row.tokens_in).toBe(1000);
    expect(row.tokens_out).toBe(200);
    expect(row.latency_ms).toBe(5000);
    expect(row.raw_response).toBeNull();
  });

  it('fills raw_prompt and tool_calls at complete time (T9 transport fix, 2026-06-10)', () => {
    insertTrace({ turnId: 't-c2', sessionId: 's-1', actor: '编纂官-cron-2h', createdAt: '2026-06-10T10:00:00Z' });
    TRACES_OPS['complete-trace'](
      [
        't-c2',
        JSON.stringify({
          completed_at: '2026-06-10T10:05:00Z',
          outcome: 'completed',
          raw_prompt: '<messages>...</messages>',
          tool_calls: '[{"tool":"Bash","input":"{\\"command\\":\\"ls\\"}"}]',
        }),
      ],
      'agent-runner',
    );
    const row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-c2') as Record<
      string,
      unknown
    >;
    expect(row.raw_prompt).toBe('<messages>...</messages>');
    expect(String(row.tool_calls)).toContain('"tool":"Bash"');
    expect(row.outcome).toBe('completed');
  });

  it('persists cost_usd and usage_json through the op-dispatch path (token-usage-accounting)', () => {
    insertTrace({ turnId: 't-usage', sessionId: 's-1', actor: '对话官', createdAt: '2026-06-30T10:00:00Z' });
    const usageJson = JSON.stringify({
      provider: 'codex',
      tokensIn: 1000,
      tokensOut: 800,
      costUsd: 0.0098,
      costEstimated: true,
      breakdown: [
        { key: 'input_tokens', label: 'Input', value: 1000 },
        { key: 'cached_input_tokens', label: 'Cached input', value: 200 },
        { key: 'output_tokens', label: 'Output', value: 500 },
        { key: 'reasoning_output_tokens', label: 'Reasoning', value: 300 },
      ],
      modelId: 'gpt-5.5',
    });
    TRACES_OPS['complete-trace'](
      [
        't-usage',
        JSON.stringify({
          completed_at: '2026-06-30T10:05:00Z',
          outcome: 'completed',
          tokens_in: 1000,
          tokens_out: 800,
          cost_usd: 0.0098,
          usage_json: usageJson,
        }),
      ],
      'agent-runner',
    );
    const row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-usage') as Record<
      string,
      unknown
    >;
    expect(row.tokens_in).toBe(1000);
    expect(row.tokens_out).toBe(800);
    expect(row.cost_usd).toBe(0.0098);
    expect(row.usage_json).toBe(usageJson);
    const parsed = JSON.parse(String(row.usage_json)) as { provider: string; costEstimated: boolean };
    expect(parsed.provider).toBe('codex');
    expect(parsed.costEstimated).toBe(true);
  });

  it('throws when turn_id does not exist', () => {
    expect(() => completeTrace({ turnId: 'missing', outcome: 'completed' })).toThrow(/no row with turn_id=missing/);
  });

  it('throws on empty payload', () => {
    insertTrace({ turnId: 't-empty', sessionId: 's-1', actor: '对话官', createdAt: '2026-05-27T10:00:00Z' });
    expect(() => completeTrace({ turnId: 't-empty' })).toThrow(/empty payload/);
  });

  it('accepts explicit null to clear a nullable field', () => {
    insertTrace({ turnId: 't-null', sessionId: 's-1', actor: '对话官', createdAt: '2026-05-27T10:00:00Z' });
    completeTrace({ turnId: 't-null', errorMessage: 'oops' });
    completeTrace({ turnId: 't-null', errorMessage: null });
    const row = getReadonlyDb()
      .prepare('SELECT error_message FROM agent_traces WHERE turn_id = ?')
      .get('t-null') as Record<string, unknown>;
    expect(row.error_message).toBeNull();
  });
});

describe('sweepTraces', () => {
  it('flips in_flight rows older than the timeout to outcome=timeout', () => {
    const stale = new Date(Date.now() - 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    insertTrace({ turnId: 't-stale', sessionId: 's-1', actor: '对话官', createdAt: stale });
    insertTrace({
      turnId: 't-fresh',
      sessionId: 's-1',
      actor: '对话官',
      createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });

    const result = sweepTraces({ timeoutMinutes: 15 });
    expect(result.flipped).toBe(1);

    const stale_row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-stale') as Record<
      string,
      unknown
    >;
    expect(stale_row.outcome).toBe('timeout');
    expect(stale_row.completed_at).toBeTruthy();
    expect(stale_row.error_message).toContain('no runner update within timeout window');

    const fresh_row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-fresh') as Record<
      string,
      unknown
    >;
    expect(fresh_row.outcome).toBe('in_flight');
  });

  it('preserves existing error_message via COALESCE', () => {
    const stale = new Date(Date.now() - 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    insertTrace({ turnId: 't-stale2', sessionId: 's-1', actor: '对话官', createdAt: stale });
    completeTrace({ turnId: 't-stale2', errorMessage: 'preserved' });
    const before = getReadonlyDb().prepare('SELECT outcome FROM agent_traces WHERE turn_id = ?').get('t-stale2') as {
      outcome: string;
    };
    expect(before.outcome).toBe('in_flight');

    sweepTraces({ timeoutMinutes: 15 });
    const after = getReadonlyDb()
      .prepare('SELECT outcome, error_message FROM agent_traces WHERE turn_id = ?')
      .get('t-stale2') as Record<string, unknown>;
    expect(after.outcome).toBe('timeout');
    expect(after.error_message).toBe('preserved');
  });

  it('reads the CHRONICLE_TRACE_TIMEOUT_MINUTES setting when no explicit opts', () => {
    const stale = new Date(Date.now() - 5 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    insertTrace({ turnId: 't-env', sessionId: 's-1', actor: '对话官', createdAt: stale });

    setTraceTimeoutSetting(() => '2');
    const result = sweepTraces();
    expect(result.flipped).toBe(1);
  });
});

describe('queryTraces', () => {
  beforeEach(() => {
    insertTrace({ turnId: 't-q1', sessionId: 's-a', actor: '对话官', createdAt: '2026-05-26T10:00:00Z' });
    insertTrace({ turnId: 't-q2', sessionId: 's-a', actor: '编纂官', createdAt: '2026-05-27T10:00:00Z' });
    insertTrace({ turnId: 't-q3', sessionId: 's-b', actor: '对话官', createdAt: '2026-05-27T11:00:00Z' });
    completeTrace({ turnId: 't-q1', outcome: 'completed' });
  });

  it('returns the documented column set', () => {
    const tbl = queryTraces({});
    expect(tbl.columns).toEqual(['id', 'turn_id', 'session_id', 'actor', 'outcome', 'latency_ms', 'created_at_local']);
    expect(tbl.rows.length).toBe(3);
  });

  it('orders by created_at DESC and honors limit', () => {
    const tbl = queryTraces({ limit: 2 });
    expect(tbl.rows.length).toBe(2);
    expect(tbl.rows[0].turn_id).toBe('t-q3');
    expect(tbl.rows[1].turn_id).toBe('t-q2');
  });

  it('filters by session, actor, and outcome', () => {
    expect(queryTraces({ session: 's-a' }).rows.map((r) => r.turn_id)).toEqual(['t-q2', 't-q1']);
    expect(queryTraces({ actor: '编纂官' }).rows.map((r) => r.turn_id)).toEqual(['t-q2']);
    expect(queryTraces({ outcome: 'completed' }).rows.map((r) => r.turn_id)).toEqual(['t-q1']);
  });

  it('filters by since (created_at >= since)', () => {
    const rows = queryTraces({ since: '2026-05-27T00:00:00Z' }).rows;
    expect(rows.map((r) => r.turn_id)).toEqual(['t-q3', 't-q2']);
  });
});

describe('TRACES_OPS dispatch', () => {
  it('insert-trace parses JSON argv[0]', () => {
    const payload = JSON.stringify({
      turn_id: 't-d1',
      session_id: 's-1',
      actor: '对话官',
      created_at: '2026-05-27T10:00:00Z',
      grounding_query: 'q',
    });
    const result = TRACES_OPS['insert-trace']([payload], 'ignored');
    expect(result.message).toContain('t-d1');
    const row = getReadonlyDb().prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get('t-d1') as Record<
      string,
      unknown
    >;
    expect(row.grounding_query).toBe('q');
  });

  it('complete-trace takes turn_id then JSON payload', () => {
    insertTrace({ turnId: 't-d2', sessionId: 's-1', actor: '对话官', createdAt: '2026-05-27T10:00:00Z' });
    const payload = JSON.stringify({ outcome: 'completed', latency_ms: 1234 });
    const result = TRACES_OPS['complete-trace'](['t-d2', payload], 'ignored');
    expect(result.message).toContain('t-d2');
    const row = getReadonlyDb()
      .prepare('SELECT outcome, latency_ms FROM agent_traces WHERE turn_id = ?')
      .get('t-d2') as Record<string, unknown>;
    expect(row.outcome).toBe('completed');
    expect(row.latency_ms).toBe(1234);
  });

  it('sweep-traces invokes via dispatch', () => {
    const stale = new Date(Date.now() - 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    insertTrace({ turnId: 't-dsweep', sessionId: 's-1', actor: '对话官', createdAt: stale });
    const result = TRACES_OPS['sweep-traces']([], 'ignored');
    expect(result.message).toMatch(/Swept \d+/);
  });
});

describe('TRACES_QUERY_OPS dispatch', () => {
  it('parses --session/--actor/--outcome/--since/--limit flags', () => {
    insertTrace({ turnId: 't-flag1', sessionId: 'session-x', actor: '对话官', createdAt: '2026-05-27T10:00:00Z' });
    insertTrace({ turnId: 't-flag2', sessionId: 'session-y', actor: '对话官', createdAt: '2026-05-27T11:00:00Z' });
    const tbl = TRACES_QUERY_OPS['query-traces'](['--session', 'session-x', '--limit', '5']);
    expect(tbl.rows.map((r) => r.turn_id)).toEqual(['t-flag1']);
  });

  it('rejects unknown flags', () => {
    expect(() => TRACES_QUERY_OPS['query-traces'](['--bogus', 'x'])).toThrow(/unknown arg/);
  });

  it('classifies an unknown query-traces flag as CHRONICLE_INVALID_INPUT (not INTERNAL)', () => {
    const result = applyReadOp({ op: 'query-traces', argv: ['--bogus', 'x'] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.code).toBe('CHRONICLE_INVALID_INPUT');
  });
});
