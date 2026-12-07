import { afterEach, beforeEach, describe, it, expect } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { readRecentFeedback, recordFeedback } from './feedback.js';
import { resultText } from './test-helpers.js';

function readEmittedSystemActions(): Array<{ id: string; kind: string; content: string }> {
  return getOutboundDb()
    .prepare("SELECT id, kind, content FROM messages_out WHERE kind = 'system' ORDER BY rowid ASC")
    .all() as Array<{ id: string; kind: string; content: string }>;
}

describe('record_feedback', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('emits a record_feedback system_action with feedback metadata only when derived_rule is absent', async () => {
    const result = await recordFeedback.handler({
      source: 'alpha',
      kind: 'free_text',
      raw_text: '随便说点啥',
      channel: 'telegram',
      user_id: 'telegram:owner',
      original_message_id: 'msg-1',
      digest_briefing_id: 42,
    });
    expect(result.isError).toBeFalsy();
    const emitted = readEmittedSystemActions();
    expect(emitted).toHaveLength(1);
    const action = JSON.parse(emitted[0].content);
    expect(action.action).toBe('record_feedback');
    expect(action.kind).toBe('free_text');
    expect(action.derived_rule).toBeUndefined();
  });

  it('emits with bundled derived_rule (rule_id, rule_text, scope) when caller provides one', async () => {
    const result = await recordFeedback.handler({
      source: 'alpha',
      kind: 'negative',
      item_ids: [101, 102],
      raw_text: '以后忽略 Gurobi 这类邮件',
      channel: 'telegram',
      user_id: 'telegram:owner',
      original_message_id: 'msg-1',
      digest_briefing_id: 42,
      derived_rule: {
        rule_text: '丢弃：Gurobi 等运筹/优化软件供应商 webinar',
        scope: 'Email',
      },
    });
    expect(result.isError).toBeFalsy();
    const emitted = readEmittedSystemActions();
    expect(emitted).toHaveLength(1);
    const action = JSON.parse(emitted[0].content);
    expect(action.derived_rule.rule_text).toBe('丢弃：Gurobi 等运筹/优化软件供应商 webinar');
    expect(action.derived_rule.scope).toBe('Email');
    expect(action.derived_rule.rule_id).toMatch(/^fb-[a-z0-9]{6}$/);
    expect(typeof resultText(result)).toBe('string');
    expect(resultText(result)).toContain(action.derived_rule.rule_id);
  });

  it('rejects a partially-malformed item_ids instead of silently recording feedback with no item association', async () => {
    const result = await recordFeedback.handler({
      source: 'gamma',
      kind: 'negative',
      item_ids: [101, '102'],
      channel: 'telegram',
      user_id: 'telegram:owner',
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for record_feedback: item_ids.1');
    expect(readEmittedSystemActions()).toHaveLength(0);
  });

  it('rejects an empty item_ids array rather than treating it as "no items"', async () => {
    const result = await recordFeedback.handler({
      source: 'gamma',
      kind: 'negative',
      item_ids: [],
      channel: 'telegram',
      user_id: 'telegram:owner',
    });
    expect(result.isError).toBe(true);
    expect(readEmittedSystemActions()).toHaveLength(0);
  });

  it('rejects unknown source / kind enums with isError', async () => {
    const result = await recordFeedback.handler({
      source: 'wrong',
      kind: 'negative',
      raw_text: 'x',
      channel: 'telegram',
      user_id: 'telegram:u',
    });
    expect(result.isError).toBe(true);
    expect(readEmittedSystemActions()).toHaveLength(0);
  });
});

describe('read_recent_feedback', () => {
  it('GETs /feed/feedback/recent and returns the items array as text', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      expect(String(url)).toMatch(/\/feed\/feedback\/recent\?days=7$/);
      return new Response(JSON.stringify({ items: [{ id: 1, source: 'alpha', kind: 'negative' }] }));
    }) as any;
    try {
      const r = await readRecentFeedback.handler({ days: 7 });
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(resultText(r))).toEqual([{ id: 1, source: 'alpha', kind: 'negative' }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('clamps days to 1..90 (default 7) and forwards optional source enum', async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = '';
    globalThis.fetch = (async (url: any) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify({ items: [] }));
    }) as any;
    try {
      await readRecentFeedback.handler({ days: 0, source: 'gamma' });
      expect(capturedUrl).toMatch(/days=1/);
      expect(capturedUrl).toMatch(/source=gamma/);
      capturedUrl = '';
      await readRecentFeedback.handler({});
      expect(capturedUrl).toMatch(/days=7/);
      expect(capturedUrl).not.toMatch(/source=/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns isError on malformed host response (missing items array)', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ wrong: 'shape' }))) as any;
    try {
      const r = await readRecentFeedback.handler({ days: 7 });
      expect(r.isError).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
