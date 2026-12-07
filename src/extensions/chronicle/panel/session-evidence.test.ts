import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { readChronicleSessionEvidence } from './session-evidence.js';

function database() {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE agent_traces (session_id TEXT, turn_id TEXT, message_id_in TEXT, model_id TEXT, usage_json TEXT, tool_calls TEXT, latency_ms INTEGER, outcome TEXT, completed_at TEXT)',
  );
  return db;
}

describe('Chronicle session evidence', () => {
  it('reads only the requested session/page and preserves distinct calls without inventing results', () => {
    const db = database();
    try {
      const insert = db.prepare(
        'INSERT INTO agent_traces (session_id, turn_id, message_id_in, model_id, usage_json, tool_calls) VALUES (?, ?, ?, NULL, ?, ?)',
      );
      const calls = JSON.stringify(
        Array.from({ length: 6 }, (_, i) => ({
          tool: i < 4 ? 'chronicle_query' : 'chronicle_write',
          input: '{"op":"lookup"}',
          started_at: '2026-10-13T14:26:28Z',
        })),
      );
      insert.run('s', 'host-1', 'in-1', '{"model":"claude-opus-5-5"}', calls);
      insert.run('other', 'host-1', 'wrong', '{}', calls);
      insert.run('s', 'host-2', 'in-2', '{}', calls);
      const evidence = readChronicleSessionEvidence('s', ['host-1'], db);
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        turnId: 'host-1',
        messageId: 'in-1',
        modelId: 'claude-opus-5-5',
        toolCount: 6,
        toolsTruncated: false,
      });
      expect(evidence[0].tools).toHaveLength(6);
      expect(new Set(evidence[0].tools!.map((tool) => tool.id)).size).toBe(6);
      expect(evidence[0].tools!.every((tool) => tool.output === null && tool.status === 'unknown')).toBe(true);
      expect(evidence[0].tools![0].input).toEqual({ op: 'lookup' });
    } finally {
      db.close();
    }
  });

  it('distinguishes missing, malformed, capped and explicitly dropped records', () => {
    const db = database();
    try {
      const insert = db.prepare(
        "INSERT INTO agent_traces (session_id, turn_id, message_id_in, model_id, usage_json, tool_calls) VALUES ('s', ?, ?, NULL, NULL, ?)",
      );
      insert.run('missing', 'm', null);
      insert.run('bad', 'b', '[{"tool":');
      insert.run('large', 'l', JSON.stringify([{ tool: 'read', input: 'x'.repeat(300_000) }]));
      insert.run('dropped', 'd', JSON.stringify([{ tool: 'read' }, { dropped_over_cap: 9 }]));
      const result = readChronicleSessionEvidence('s', ['missing', 'bad', 'large', 'dropped'], db);
      expect(result.find((row) => row.turnId === 'missing')).toMatchObject({
        tools: null,
        toolCount: null,
        toolsTruncated: false,
      });
      expect(result.find((row) => row.turnId === 'bad')).toMatchObject({ tools: null, toolsTruncated: true });
      expect(result.find((row) => row.turnId === 'large')).toMatchObject({
        tools: null,
        toolCount: 1,
        toolsTruncated: true,
      });
      expect(result.find((row) => row.turnId === 'dropped')).toMatchObject({ toolCount: 10, toolsTruncated: true });
    } finally {
      db.close();
    }
  });

  it('gives every turn its own tool budget instead of one shared page budget', () => {
    const db = database();
    try {
      const insert = db.prepare(
        "INSERT INTO agent_traces (session_id, turn_id, message_id_in, tool_calls) VALUES ('s', ?, ?, ?)",
      );
      const calls = JSON.stringify(Array.from({ length: 40 }, () => ({ tool: 'exec', input: 'y'.repeat(4000) })));
      const turnIds = Array.from({ length: 12 }, (_, index) => `turn-${index}`);
      for (const turnId of turnIds) insert.run(turnId, `in-${turnId}`, calls);
      const result = readChronicleSessionEvidence('s', turnIds, db);
      expect(result).toHaveLength(12);
      expect(result.every((row) => row.tools?.length === 40 && row.toolsTruncated === false)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('reads the recorded turn latency, completion and an explicit empty tool list', () => {
    const db = database();
    try {
      db.prepare(
        "INSERT INTO agent_traces VALUES ('s', 'done', 'in-done', 'claude-synthetic-1', NULL, '[]', 4200, 'completed', '2026-10-13T14:30:00Z'), ('s', 'open', 'in-open', NULL, NULL, NULL, NULL, 'in_flight', NULL)",
      ).run();
      const result = readChronicleSessionEvidence('s', ['done', 'open'], db);
      expect(result.find((row) => row.turnId === 'done')).toMatchObject({
        modelId: 'claude-synthetic-1',
        latencyMs: 4200,
        outcome: 'completed',
        completedAt: '2026-10-13T14:30:00Z',
        toolCount: 0,
        tools: [],
      });
      expect(result.find((row) => row.turnId === 'open')).toMatchObject({
        latencyMs: null,
        outcome: 'in_flight',
        completedAt: null,
        toolCount: null,
        tools: null,
      });
    } finally {
      db.close();
    }
  });
});
