import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { classifyFailure, componentFor, summarizeEvents } from './runtime-event-stats.js';

describe('runtime event stats', () => {
  it('uses a half-open UTC window and keeps historical uncertainty visible', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE runtime_events (
        kind TEXT, severity TEXT, occurred_at TEXT, causation_id TEXT, detail_json TEXT
      )`);
      const insert = db.prepare('INSERT INTO runtime_events VALUES (?, ?, ?, ?, ?)');
      insert.run(
        'agent.sdk-error',
        'error',
        '2026-09-09T12:20:00.000Z',
        null,
        JSON.stringify({ kind: 'agent.sdk-error', classification: 'quota' }),
      );
      insert.run(
        'agent.mcp-tool-error',
        'error',
        '2026-09-22T00:00:00.000Z',
        'cause-1',
        JSON.stringify({
          kind: 'agent.mcp-tool-error',
          tool: 'chronicle_query',
          errorCode: 'CHRONICLE_INTERNAL_ERROR',
        }),
      );
      insert.run(
        'agent.sdk-error',
        'warn',
        '2026-09-22T01:00:00.000Z',
        null,
        JSON.stringify({ kind: 'agent.sdk-error', classification: 'network' }),
      );
      insert.run(
        'agent.sdk-error',
        'info',
        '2026-09-22T02:00:00.000Z',
        null,
        JSON.stringify({ kind: 'agent.sdk-error', failureClass: 'input' }),
      );
      insert.run('task.outcome', 'warn', '2026-09-23T12:20:00.000Z', null, '{}');
      const stats = summarizeEvents(db, {
        end: '2026-09-23T12:20:00Z',
        days: 14,
        severities: ['warn', 'error', 'critical'],
      });
      expect(stats.total).toBe(3);
      expect(stats.withCausationId).toBe(1);
      expect(stats.byFailureClass).toEqual([
        { key: 'unclassified', count: 1 },
        { key: 'upstream-quota', count: 1 },
        { key: 'upstream-transient', count: 1 },
      ]);
      expect(stats.byComponent).toContainEqual({ key: 'chronicle', count: 1 });
    } finally {
      db.close();
    }
  });

  it('does not infer input from a legacy internal error code', () => {
    expect(classifyFailure({ kind: 'agent.mcp-tool-error', errorCode: 'CHRONICLE_INTERNAL_ERROR' })).toEqual({
      value: 'unclassified',
      basis: 'none',
    });
    expect(componentFor('agent.mcp-tool-error', { tool: 'chronicle_query' })).toBe('chronicle');
  });
});
