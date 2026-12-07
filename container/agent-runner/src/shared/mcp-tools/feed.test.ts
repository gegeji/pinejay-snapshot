import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { feedTools, handleEmitEmailDigest, handleReadEmailItems } from './feed.js';
import { listSelectedTools } from './server.js';
import { resultText } from './test-helpers.js';

const originalFetch = globalThis.fetch;

async function callFeedTool(name: string, args: unknown) {
  const entry = feedTools.find((candidate) => candidate.tool.name === name);
  if (!entry) throw new Error(`no feed tool ${name}`);
  return entry.handler(args);
}

function installFetch(handler: (url: string) => unknown, init: ResponseInit = { status: 200 }): void {
  globalThis.fetch = mock(async (url: string | URL) => {
    const body = handler(String(url));
    return new Response(JSON.stringify(body), init);
  }) as unknown as typeof fetch;
}

function outboundRowCount(): number {
  const row = getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get() as { count: number };
  return row.count;
}

beforeEach(() => {
  delete process.env.NANOCLAW_HOST_FEED_URL;
  delete process.env.ANTHROPIC_BASE_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionDb();
  delete process.env.NANOCLAW_HOST_FEED_URL;
  delete process.env.ANTHROPIC_BASE_URL;
});

describe('feed MCP read tools', () => {
  test('read_feed_pending forwards clamped limit to host endpoint and returns items JSON', async () => {
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/pending?limit=200');
      return { items: [{ id: 1, body: 'a' }] };
    });

    const result = await callFeedTool('read_feed_pending', { limit: 999 });

    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify([{ id: 1, body: 'a' }]) }]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test('feed and email reads carry the container bearer the Host checks', async () => {
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'container-bearer';
    process.env.NANOCLAW_HOST_EMAIL_URL = 'http://host.test:3001/email';
    const seen: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await callFeedTool('read_feed_pending', { limit: 5 });
      await handleReadEmailItems({ item_ids: [1] });
    } finally {
      delete process.env.NANOCLAW_HOST_SERVICE_BEARER;
      delete process.env.NANOCLAW_HOST_EMAIL_URL;
    }
    expect(seen.map((call) => call.url)).toEqual([
      'http://host.docker.internal:3001/feed/pending?limit=5',
      'http://host.test:3001/email/items?ids=1&offset=0',
    ]);
    expect(seen.every((call) => call.authorization === 'Bearer container-bearer')).toBe(true);
  });

  test('read_feed_pending derives default host origin from ANTHROPIC_BASE_URL', async () => {
    process.env.ANTHROPIC_BASE_URL = 'http://192.0.2.10:3001/anthropic';
    installFetch((url) => {
      expect(url).toBe('http://192.0.2.10:3001/feed/pending?limit=10');
      return { items: [{ id: 2, body: 'via proxy origin' }] };
    });

    const result = await callFeedTool('read_feed_pending', { limit: 10 });

    expect(resultText(result)).toBe(JSON.stringify([{ id: 2, body: 'via proxy origin' }]));
  });

  test('read_score_history forwards clamped top_n to overridden host endpoint', async () => {
    process.env.NANOCLAW_HOST_FEED_URL = 'http://127.0.0.1:3999/feed/';
    process.env.ANTHROPIC_BASE_URL = 'http://192.0.2.10:3001/anthropic';
    installFetch((url) => {
      expect(url).toBe('http://127.0.0.1:3999/feed/score-history?top_n=1');
      return { items: [{ item_id: 7, score: 95 }] };
    });

    const result = await callFeedTool('read_score_history', { top_n: 0 });

    expect(resultText(result)).toBe(JSON.stringify([{ item_id: 7, score: 95 }]));
  });

  test('read_score_history returns tool error on host HTTP failure', async () => {
    installFetch(() => ({ error: 'nope' }), { status: 503 });

    const result = await callFeedTool('read_score_history', { top_n: 10 });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('host feed endpoint returned HTTP 503');
  });

  test('read_feed_pending returns tool error when host response shape is malformed', async () => {
    installFetch(() => ({ rows: [] }));

    const result = await callFeedTool('read_feed_pending', { limit: 10 });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('host feed endpoint response missing items array');
  });

  test('read_recent_briefings returns tool error when fetch rejects', async () => {
    globalThis.fetch = mock(async () => {
      throw new Error('connection refused');
    }) as unknown as typeof fetch;

    const result = await callFeedTool('read_recent_briefings', { days: 7 });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('connection refused');
  });

  test('does not expose retired read_interest_profile', () => {
    expect(feedTools.map(({ tool }) => tool.name)).not.toContain('read_interest_profile');
    expect(listSelectedTools().map((tool) => tool.name)).not.toContain('read_interest_profile');
  });

  test('read_curation_rules renders the two live sections and active preferences', async () => {
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/curation-rules');
      return {
        manual: '- 手写：保留一手研究',
        auto: '- 自动追加：忽略 listicle',
        preferences: [{ scope: 'topic', object: 'science', choice: 'more' }],
      };
    });

    const result = await callFeedTool('read_curation_rules', {});

    const text = resultText(result);
    expect(text).toContain('## 手写规则');
    expect(text).toContain('treat as authoritative');
    expect(text).toContain('- 手写：保留一手研究');
    expect(text).toContain('## 反馈自动追加');
    expect(text).toContain('feed_intel-appended');
    expect(text).toContain('- 自动追加：忽略 listicle');
    expect(text).not.toContain('综合归档');
    expect(text).toContain('## 当前明确推荐偏好');
    expect(text).toContain('"object":"science","choice":"more"');
    const manualIdx = text.indexOf('## 手写规则');
    const autoIdx = text.indexOf('## 反馈自动追加');
    const preferencesIdx = text.indexOf('## 当前明确推荐偏好');
    expect(manualIdx).toBeLessThan(autoIdx);
    expect(autoIdx).toBeLessThan(preferencesIdx);
  });

  test('read_curation_rules renders empty sections as (empty) placeholder', async () => {
    installFetch(() => ({ manual: '', auto: '' }));

    const result = await callFeedTool('read_curation_rules', {});

    const text = resultText(result);
    expect(text.match(/\(empty\)/g)?.length).toBe(2);
    expect(text).toContain('[]');
  });

  test('read_curation_rules returns tool error when host response is missing sections', async () => {
    installFetch(() => ({ body: 'old shape' }));

    const result = await callFeedTool('read_curation_rules', {});

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('malformed');
  });

  test('read_email_items reads selected email rows by id from host endpoint', async () => {
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/email-items?ids=3%2C4&offset=0');
      return { items: [{ id: 3, subject: 'A' }] };
    });

    const result = await handleReadEmailItems({ item_ids: [3, 4] });

    expect(resultText(result)).toBe(JSON.stringify([{ id: 3, subject: 'A' }]));
  });

  test('read_email_items caps an oversized body and annotates the truncation', async () => {
    const hugeBody = 'x'.repeat(900_000);
    installFetch(() => ({ items: [{ id: 3, subject: 'arXiv', body: hugeBody }] }));

    const result = await handleReadEmailItems({ item_ids: [3] });

    const items = JSON.parse(resultText(result)) as Array<{
      id: number;
      body: string;
      body_truncated?: boolean;
      body_original_length?: number;
    }>;
    expect(items).toHaveLength(1);
    expect(items[0]!.body.length).toBeLessThan(hugeBody.length);
    expect(items[0]!.body.length).toBeLessThanOrEqual(30_000 + 200);
    expect(items[0]!.body).toContain('host body truncated for digest');
    expect(items[0]!.body_truncated).toBe(true);
    expect(items[0]!.body_original_length).toBe(900_000);
  });

  test('read_email_items leaves a small body untouched', async () => {
    installFetch(() => ({ items: [{ id: 7, subject: 'short', body: 'tiny body' }] }));

    const result = await handleReadEmailItems({ item_ids: [7] });

    const items = JSON.parse(resultText(result)) as Array<{ body: string; body_truncated?: boolean }>;
    expect(items[0]!.body).toBe('tiny body');
    expect(items[0]!.body_truncated).toBeUndefined();
  });

  test('read_feed_pool_today validates YYYY-MM-DD and reads dated pool items', async () => {
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/pool-today?date=2026-05-08');
      return { items: [{ item_id: 3, title: 'daily' }] };
    });

    const result = await callFeedTool('read_feed_pool_today', { date: '2026-05-08' });

    expect(resultText(result)).toBe(JSON.stringify([{ item_id: 3, title: 'daily' }]));
  });

  test('read_feed_pool_today rejects non-calendar date strings before HTTP', async () => {
    globalThis.fetch = mock(async () => {
      throw new Error('fetch should not be called');
    }) as unknown as typeof fetch;

    const result = await callFeedTool('read_feed_pool_today', { date: '2026-99-99' });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('date must be YYYY-MM-DD');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('read_recent_briefings forwards clamped days and returns briefings JSON', async () => {
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/recent-briefings?days=30');
      return { briefings: [{ id: 5, content_md: 'brief' }] };
    });

    const result = await callFeedTool('read_recent_briefings', { days: 100 });

    expect(resultText(result)).toBe(JSON.stringify([{ id: 5, content_md: 'brief' }]));
  });

  test('search_feed_briefings forwards the phrase and clamped days and returns the host result', async () => {
    const body = { query: '杂质 k', days: 90, entries: [{ number: 9 }], items: [{ item_id: 312133 }] };
    installFetch((url) => {
      expect(url).toBe(
        `http://host.docker.internal:3001/feed/briefing-search?q=${encodeURIComponent('杂质 k').replaceAll('%20', '+')}&days=90`,
      );
      return body;
    });

    const result = await callFeedTool('search_feed_briefings', { query: '杂质 k', days: 400 });

    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toBe(JSON.stringify(body));
  });

  test('read_feed_item forwards the id and rejects a missing one without fetching', async () => {
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/item?id=7&offset=0&supplement=false');
      return { item: { item_id: 7, text: 'body' } };
    });

    expect(resultText(await callFeedTool('read_feed_item', { item_id: 7 }))).toBe(
      JSON.stringify({ item: { item_id: 7, text: 'body' } }),
    );

    const fetchMock = globalThis.fetch;
    const missing = await callFeedTool('read_feed_item', {});
    expect(missing.isError).toBe(true);
    expect(resultText(missing)).toContain('Invalid arguments for read_feed_item: item_id');
    const blank = await callFeedTool('search_feed_briefings', { query: '  ' });
    expect(blank.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(feedTools.map((tool) => tool.tool.name)).toEqual(
      expect.arrayContaining(['search_feed_briefings', 'read_feed_item']),
    );
  });
});

describe('feed MCP write tools', () => {
  test('write_feed_score emits a system action message via outbound DB', async () => {
    initTestSessionDb();

    const result = await callFeedTool('write_feed_score', {
      item_id: 42,
      score: 8.1,
      in_pool: true,
      recommendation: 'good',
      reason: 'matches',
      model_used: 'codex/gpt-5.5',
      tier: 1,
    });

    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toContain('scored item 42');

    const rows = getOutboundDb().prepare('SELECT * FROM messages_out').all() as Array<{
      kind: string;
      content: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('system');
    expect(JSON.parse(rows[0].content)).toEqual({
      action: 'write_feed_score',
      actual_topic: 'unknown',
      event_key: null,
      new_fact: null,
      evidence_complete: null,
      item_id: 42,
      score: 8.1,
      in_pool: true,
      recommendation: 'good',
      reason: 'matches',
      model_used: 'codex/gpt-5.5',
      tier: 1,
    });
  });

  test('write_feed_score reports an actionable failure when the outbound write dies', async () => {
    const { outbound } = initTestSessionDb();
    outbound.exec('DROP TABLE messages_out');

    const result = await callFeedTool('write_feed_score', {
      item_id: 42,
      score: 8.1,
      in_pool: true,
      model_used: 'codex/gpt-5.5',
      tier: 1,
    });

    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain('write_feed_score did NOT record item 42');
    expect(text).toContain('Retry this call once');
    closeSessionDb();
  });

  test('write_feed_score rejects invalid item_id values before outbound write', async () => {
    for (const item_id of [0, -1, 1.5]) {
      initTestSessionDb();

      const result = await callFeedTool('write_feed_score', {
        item_id,
        score: 8.1,
        in_pool: true,
        model_used: 'codex/gpt-5.5',
        tier: 1,
      });

      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('item_id');
      expect(outboundRowCount()).toBe(0);
      closeSessionDb();
    }
  });

  test('write_feed_score rejects invalid tier values before outbound write', async () => {
    for (const tier of [0, 3, 1.5]) {
      initTestSessionDb();

      const result = await callFeedTool('write_feed_score', {
        item_id: 42,
        score: 8.1,
        in_pool: true,
        model_used: 'codex/gpt-5.5',
        tier,
      });

      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('tier');
      expect(outboundRowCount()).toBe(0);
      closeSessionDb();
    }
  });

  test('emit_daily_briefing emits a structured-items system action, carrying an optional keyword', async () => {
    initTestSessionDb();
    installFetch((url) => {
      expect(url).toBe('http://host.docker.internal:3001/feed/emitable-briefing-items?date=2026-05-08');
      return {
        items: [
          { item_id: 42, title: 'a' },
          { item_id: 43, title: 'b' },
        ],
        silent_reason: null,
      };
    });

    const result = await callFeedTool('emit_daily_briefing', {
      briefing_date: '2026-05-08',
      items: [
        {
          item_id: 42,
          group: '模型 · 资本',
          headline: '智谱万亿估值',
          summary: '频道摘要一。',
          paragraph: 'p1',
          keyword: '智谱',
        },
        {
          item_id: 43,
          group: '模型 · 资本',
          headline: 'GLM-5.2 出海',
          summary: '频道摘要二。',
          paragraph: 'p2',
        },
      ],
      exploration_count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toContain('2026-05-08');
    expect(resultText(result)).toContain('items=2');

    const rows = getOutboundDb().prepare('SELECT * FROM messages_out').all() as Array<{
      kind: string;
      content: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('system');
    expect(JSON.parse(rows[0].content)).toEqual({
      action: 'emit_daily_briefing',
      briefing_date: '2026-05-08',
      telegraph_title: null,
      items: [
        {
          item_id: 42,
          group: '模型 · 资本',
          headline: '智谱万亿估值',
          summary: '频道摘要一。',
          paragraph: 'p1',
          keyword: '智谱',
        },
        {
          item_id: 43,
          group: '模型 · 资本',
          headline: 'GLM-5.2 出海',
          summary: '频道摘要二。',
          paragraph: 'p2',
        },
      ],
      exploration_count: 5,
    });
  });

  test('emit_daily_briefing hands a non-candidate item_id back to the agent instead of sending', async () => {
    initTestSessionDb();
    installFetch(() => ({
      items: [
        { item_id: 392355, title: '突发！Anthropic设立生物学实验室' },
        { item_id: 43, title: 'b' },
      ],
      silent_reason: null,
    }));
    const item = (item_id: number) => ({ item_id, group: 'g', headline: 'h', summary: 's', paragraph: 'p' });

    const result = await callFeedTool('emit_daily_briefing', {
      briefing_date: '2026-09-21',
      items: [item(393355), item(43)],
      exploration_count: 0,
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('was NOT sent: item_id 393355 is not among the candidates');
    expect(resultText(result)).toContain('392355 突发！Anthropic设立生物学实验室');
    expect(outboundRowCount()).toBe(0);
  });

  test('emit_daily_briefing still sends when the candidate list cannot be read', async () => {
    initTestSessionDb();
    installFetch(() => ({ error: 'boom' }), { status: 500 });

    const result = await callFeedTool('emit_daily_briefing', {
      briefing_date: '2026-09-21',
      items: [{ item_id: 7, group: 'g', headline: 'h', summary: 's', paragraph: 'p' }],
      exploration_count: 0,
    });

    expect(result.isError).toBeUndefined();
    expect(outboundRowCount()).toBe(1);
  });

  test('emit_daily_briefing rejects invalid item_id before outbound write', async () => {
    for (const item_id of [0, -1, 1.5]) {
      initTestSessionDb();

      const result = await callFeedTool('emit_daily_briefing', {
        briefing_date: '2026-05-08',
        items: [{ item_id, group: 'g', headline: 'h', summary: 's', paragraph: 'p' }],
        exploration_count: 5,
      });

      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('item_id');
      expect(outboundRowCount()).toBe(0);
      closeSessionDb();
    }
  });

  test('emit_daily_briefing rejects a non-string keyword before outbound write', async () => {
    initTestSessionDb();

    const result = await callFeedTool('emit_daily_briefing', {
      briefing_date: '2026-05-08',
      items: [{ item_id: 42, group: 'g', headline: 'h', summary: 's', paragraph: 'p', keyword: 123 }],
      exploration_count: 5,
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('keyword');
    expect(outboundRowCount()).toBe(0);
    closeSessionDb();
  });

  test('emit_daily_briefing rejects invalid exploration_count before outbound write', async () => {
    for (const exploration_count of [-1, 1.5]) {
      initTestSessionDb();

      const result = await callFeedTool('emit_daily_briefing', {
        briefing_date: '2026-05-08',
        items: [{ item_id: 42, group: 'g', headline: 'h', summary: 's', paragraph: 'p' }],
        exploration_count,
      });

      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('exploration_count');
      expect(outboundRowCount()).toBe(0);
      closeSessionDb();
    }
  });

  test('emit_daily_briefing rejects a missing channel summary before outbound write', async () => {
    initTestSessionDb();

    const result = await callFeedTool('emit_daily_briefing', {
      briefing_date: '2026-05-08',
      items: [{ item_id: 42, group: 'g', headline: 'h', paragraph: 'p' }],
      exploration_count: 5,
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('summary');
    expect(outboundRowCount()).toBe(0);
    closeSessionDb();
  });

  test('emit_email_digest emits a system action with the agent-written summary', async () => {
    initTestSessionDb();

    const result = await handleEmitEmailDigest({
      logical_channel_id: 'email-digest',
      content_md: '## 邮件摘要\n- A',
      item_ids: [3, 4],
    });

    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toContain('email digest emitted');

    const rows = getOutboundDb().prepare('SELECT * FROM messages_out').all() as Array<{
      kind: string;
      content: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('system');
    expect(JSON.parse(rows[0].content)).toEqual({
      action: 'emit_email_digest',
      logical_channel_id: 'email-digest',
      content_md: '## 邮件摘要\n- A',
      item_ids: [3, 4],
    });
  });

  test('emit_email_digest rejects duplicate item ids before outbound write', async () => {
    initTestSessionDb();

    const result = await handleEmitEmailDigest({
      logical_channel_id: 'email-digest',
      content_md: '## 邮件摘要\n- A',
      item_ids: [3, 3],
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('duplicates');
    expect(outboundRowCount()).toBe(0);
    closeSessionDb();
  });

  describe('Host evidence pre-check', () => {
    const summaries: Parameters<typeof handleEmitEmailDigest>[0]['summaries'] = [
      {
        email_id: 3,
        status: 'displayed',
        evidence: [{ field: 'summary', quote: 'GMI Cloud wants $300 million for chips' }],
      },
    ];
    afterEach(() => {
      delete process.env.NANOCLAW_HOST_EMAIL_URL;
    });

    test('a rejected quote returns which email and quote failed, and nothing is emitted', async () => {
      initTestSessionDb();
      process.env.NANOCLAW_HOST_EMAIL_URL = 'http://host.test:3001/email';
      const calls: Array<{ url: string; body: unknown }> = [];
      globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'Some evidence quotes are not in the saved source',
            issues: [
              'email 3: evidence[0] (summary) is not in the saved source: "GMI Cloud wants $300 million for chips"',
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const result = await handleEmitEmailDigest({
        logical_channel_id: 'email-digest',
        content_md: '## 邮件摘要',
        item_ids: [3],
        summaries,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('http://host.test:3001/email/digest/check');
      expect(calls[0].body).toMatchObject({ item_ids: [3], summaries });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('NOT accepted');
      expect(resultText(result)).toContain('email 3: evidence[0]');
      expect(outboundRowCount()).toBe(0);
    });

    test('a batch that already went out is not an error and nothing is emitted again', async () => {
      initTestSessionDb();
      process.env.NANOCLAW_HOST_EMAIL_URL = 'http://host.test:3001/email';
      installFetch(() => ({
        ok: false,
        error: 'Every email in item_ids was already summarized, suppressed or skipped',
        issues: [],
        alreadyDisposed: true,
      }));

      const result = await handleEmitEmailDigest({
        logical_channel_id: 'email-digest',
        content_md: '## 邮件摘要',
        item_ids: [3],
        summaries,
      });

      expect(result.isError).toBeUndefined();
      expect(resultText(result)).toContain('Do not retry');
      expect(outboundRowCount()).toBe(0);
    });

    test('a structural rejection is an error without the quoting advice', async () => {
      initTestSessionDb();
      process.env.NANOCLAW_HOST_EMAIL_URL = 'http://host.test:3001/email';
      installFetch(() => ({ ok: false, error: 'Every email requires exactly one source coverage record', issues: [] }));

      const result = await handleEmitEmailDigest({
        logical_channel_id: 'email-digest',
        content_md: '## 邮件摘要',
        item_ids: [3],
        summaries,
      });

      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('exactly one source coverage record');
      expect(resultText(result)).not.toContain('Copy each quote verbatim');
      expect(outboundRowCount()).toBe(0);
    });

    test('an accepted digest is emitted after the check', async () => {
      initTestSessionDb();
      process.env.NANOCLAW_HOST_EMAIL_URL = 'http://host.test:3001/email/';
      installFetch(() => ({ ok: true }));

      const result = await handleEmitEmailDigest({
        logical_channel_id: 'email-digest',
        content_md: '## 邮件摘要',
        item_ids: [3],
        summaries,
      });

      expect(result.isError).toBeUndefined();
      expect(outboundRowCount()).toBe(1);
    });

    test('an unreachable Host still emits; delivery applies the same rules', async () => {
      initTestSessionDb();
      process.env.NANOCLAW_HOST_EMAIL_URL = 'http://host.test:3001/email';
      globalThis.fetch = mock(async () => {
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch;

      const result = await handleEmitEmailDigest({
        logical_channel_id: 'email-digest',
        content_md: '## 邮件摘要',
        item_ids: [3],
        summaries,
      });

      expect(result.isError).toBeUndefined();
      expect(outboundRowCount()).toBe(1);
    });
  });
});

describe('record_silent_briefing MCP tool', () => {
  test('writes a system action row to outbound DB', async () => {
    initTestSessionDb();

    const result = await callFeedTool('record_silent_briefing', {
      briefing_date: '2026-05-12',
      reason: 'no_new_value',
    });

    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toContain('2026-05-12');

    const rows = getOutboundDb().prepare('SELECT * FROM messages_out').all() as Array<{
      kind: string;
      content: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('system');
    const parsed = JSON.parse(rows[0].content);
    expect(parsed.action).toBe('record_silent_briefing');
    expect(parsed.briefing_date).toBe('2026-05-12');
    expect(parsed.reason).toBe('no_new_value');
  });

  test('accepts fetcher_degraded as a valid reason', async () => {
    initTestSessionDb();

    const result = await callFeedTool('record_silent_briefing', {
      briefing_date: '2026-05-12',
      reason: 'fetcher_degraded',
    });

    expect(result.isError).toBeUndefined();

    const rows = getOutboundDb().prepare('SELECT * FROM messages_out').all() as Array<{
      kind: string;
      content: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content).reason).toBe('fetcher_degraded');
  });

  test('rejects invalid reason before outbound write', async () => {
    initTestSessionDb();

    const result = await callFeedTool('record_silent_briefing', {
      briefing_date: '2026-05-12',
      reason: 'bogus',
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('reason');
    expect(outboundRowCount()).toBe(0);
  });

  test('rejects invalid briefing_date before outbound write', async () => {
    initTestSessionDb();

    const result = await callFeedTool('record_silent_briefing', {
      briefing_date: 'not-a-date',
      reason: 'no_new_value',
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('briefing_date');
    expect(outboundRowCount()).toBe(0);
  });
});

describe('read_emitable_briefing_items MCP tool', () => {
  beforeEach(() => {
    process.env.NANOCLAW_HOST_FEED_URL = 'http://stub';
  });

  test('returns the JSON body when host endpoint succeeds', async () => {
    const expectedBody = {
      items: [{ item_id: 1, source_kind: 'x_user', score: 8.5, recommendation: 'rec', body: 'b' }],
      pool_size: 1,
      excluded_by_dedup: 0,
      excluded_by_age: 0,
      excluded_by_score: 0,
      fetcher_health: { dead_sources: [], today_increment: 5 },
      silent_reason: null,
    };
    globalThis.fetch = mock(async (url: string | URL) => {
      expect(String(url)).toBe('http://stub/emitable-briefing-items?date=2026-05-13');
      return new Response(JSON.stringify(expectedBody), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await callFeedTool('read_emitable_briefing_items', { date: '2026-05-13' });
    const text = resultText(result);
    const parsed = JSON.parse(text);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.silent_reason).toBeNull();
  });

  test('rejects invalid date arg', async () => {
    globalThis.fetch = mock(async () => {
      throw new Error('fetch should not be called');
    }) as unknown as typeof fetch;

    const result = await callFeedTool('read_emitable_briefing_items', { date: 'not-a-date' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('date must be YYYY-MM-DD');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
