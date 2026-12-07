import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { completeTrace } from './chronicle-trace-complete.js';
import { initTestSessionDb, getOutboundDb, closeSessionDb } from '../../core/db/connection.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

interface OutRow {
  id: string;
  kind: string;
  content: string;
}

function outboundRows(): OutRow[] {
  return getOutboundDb().prepare('SELECT id, kind, content FROM messages_out ORDER BY rowid').all() as OutRow[];
}

describe('completeTrace', () => {
  it('enqueues a chronicle_command row carrying op=complete-trace with the payload', () => {
    completeTrace({
      turn_id: 'turn-abc',
      completed_at: '2026-06-10T12:00:00Z',
      outcome: 'completed',
      raw_prompt: 'the formatted prompt',
      raw_response: 'final text',
      tool_calls: '[{"tool":"Bash"}]',
      latency_ms: 1234,
      message_id_out: 'out-1',
    });

    const rows = outboundRows();
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe('chronicle_command');

    const content = JSON.parse(rows[0].content) as { op: string; argv: string[]; actor: string };
    expect(content.op).toBe('complete-trace');
    expect(content.actor).toBe('agent-runner');
    expect(content.argv[0]).toBe('turn-abc');

    const payload = JSON.parse(content.argv[1]) as Record<string, unknown>;
    expect(payload.outcome).toBe('completed');
    expect(payload.raw_prompt).toBe('the formatted prompt');
    expect(payload.raw_response).toBe('final text');
    expect(payload.tool_calls).toBe('[{"tool":"Bash"}]');
    expect(payload.latency_ms).toBe(1234);
    expect(payload.message_id_out).toBe('out-1');
    expect('tokens_in' in payload).toBe(false);
    expect('error_message' in payload).toBe(false);
  });

  it('forwards cost_usd and usage_json when present', () => {
    const usageJson = JSON.stringify({
      provider: 'claude',
      tokensIn: 150,
      tokensOut: 50,
      costUsd: 0.0123,
      costEstimated: false,
      breakdown: [{ key: 'input_tokens', label: 'Input', value: 100 }],
    });
    completeTrace({
      turn_id: 'turn-usage',
      completed_at: '2026-06-30T12:00:00Z',
      outcome: 'completed',
      tokens_in: 150,
      tokens_out: 50,
      cost_usd: 0.0123,
      usage_json: usageJson,
    });
    const content = JSON.parse(outboundRows()[0].content) as { argv: string[] };
    const payload = JSON.parse(content.argv[1]) as Record<string, unknown>;
    expect(payload.tokens_in).toBe(150);
    expect(payload.tokens_out).toBe(50);
    expect(payload.cost_usd).toBe(0.0123);
    expect(payload.usage_json).toBe(usageJson);
  });

  it('omits cost_usd and usage_json when not provided', () => {
    completeTrace({
      turn_id: 'turn-no-usage',
      completed_at: '2026-06-30T12:00:00Z',
      outcome: 'completed',
    });
    const content = JSON.parse(outboundRows()[0].content) as { argv: string[] };
    const payload = JSON.parse(content.argv[1]) as Record<string, unknown>;
    expect('cost_usd' in payload).toBe(false);
    expect('usage_json' in payload).toBe(false);
  });

  it('skips silently when turn_id is null, undefined, or empty', () => {
    completeTrace({ turn_id: null, completed_at: '2026-06-10T12:00:00Z', outcome: 'completed' });
    completeTrace({ turn_id: undefined, completed_at: '2026-06-10T12:00:00Z', outcome: 'error' });
    completeTrace({ turn_id: '', completed_at: '2026-06-10T12:00:00Z', outcome: 'completed' });
    expect(outboundRows().length).toBe(0);
  });

  it('caps oversized text fields at 32KB with a truncation marker', () => {
    const big = 'p'.repeat(64 * 1024);
    completeTrace({
      turn_id: 'turn-big',
      completed_at: '2026-06-10T12:00:00Z',
      outcome: 'completed',
      raw_prompt: big,
      raw_response: big,
    });

    const content = JSON.parse(outboundRows()[0].content) as { argv: string[] };
    const payload = JSON.parse(content.argv[1]) as { raw_prompt: string; raw_response: string };
    for (const field of [payload.raw_prompt, payload.raw_response]) {
      expect(field.endsWith('…[truncated]')).toBe(true);
      expect(Buffer.byteLength(field, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    }
  });

  it('error-path payload carries error_message without response fields', () => {
    completeTrace({
      turn_id: 'turn-err',
      completed_at: '2026-06-10T12:00:00Z',
      outcome: 'error',
      error_message: 'SDK threw',
      latency_ms: 50,
    });
    const content = JSON.parse(outboundRows()[0].content) as { argv: string[] };
    const payload = JSON.parse(content.argv[1]) as Record<string, unknown>;
    expect(payload.outcome).toBe('error');
    expect(payload.error_message).toBe('SDK threw');
    expect('raw_response' in payload).toBe(false);
  });
});
