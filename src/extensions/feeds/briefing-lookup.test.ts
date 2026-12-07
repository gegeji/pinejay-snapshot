import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  feedItemPlainText,
  findBriefingByQuotedText,
  parseBriefingEntries,
  phraseMatcher,
  readFeedItemText,
  searchBriefings,
  feedChatBriefingBlock,
  selectFeedChatBriefingContext,
} from './briefing-lookup.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { renderDigestBody, type DigestItem } from './digest-render.js';
import { insertBriefing, insertScore, insertSource, markItemsBriefed, upsertItems } from './queries.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-briefing-lookup-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function seedBriefing(
  date: string,
  items: Array<Omit<DigestItem, 'item_id' | 'paragraph'> & { body: string }>,
): number {
  const sourceId = insertSource(db, { kind: 'rss', identifier: `src-${date}`, display_name: `刊物 ${date}` });
  const itemIds = items.map((item, index) => {
    upsertItems(db, sourceId, [
      {
        external_id: `${date}-${index}`,
        title: item.headline,
        url: `https://example.com/${date}/${index}`,
        body: item.body,
        fetched_at: `${date}T00:00:00.000Z`,
      },
    ]);
    const row = db
      .prepare('SELECT id FROM feed_items WHERE source_id = ? AND external_id = ?')
      .get(sourceId, `${date}-${index}`) as { id: number };
    db.prepare("UPDATE feed_items SET status = 'scored' WHERE id = ?").run(row.id);
    insertScore(db, { item_id: row.id, score: 8, in_pool: true, recommendation: 'r', model_used: 'test', tier: 1 });
    return row.id;
  });
  const digestItems: DigestItem[] = items.map((item, index) => ({ ...item, item_id: itemIds[index], paragraph: 'p' }));
  const briefingId = insertBriefing(db, {
    briefing_date: date,
    sent_at: `${date}T14:00:00.000Z`,
    content_md: renderDigestBody(digestItems, {
      briefingDate: date,
      telegraphUrl: `https://telegra.ph/${date}`,
      feedbackButtonLimit: 12,
    }),
    telegraph_url: `https://telegra.ph/${date}`,
    item_count: items.length,
    exploration_count: 0,
  });
  markItemsBriefed(db, itemIds, briefingId);
  return briefingId;
}

function seedImpurityAndLatest(): { olderId: number; latestId: number } {
  const olderId = seedBriefing(daysAgo(28), [
    {
      group: '民生 · 公共安全',
      headline: '普通食品偷加处方药杂质 K，7.48 元成本卖到 598 元',
      keyword: '杂质 K',
      summary: '监管部门检出非布司他异丙基衍生物，俗称非布司他杂质 K。',
      body: '<p>检测人员发现神秘物质就是非布司他异丙基衍生物，俗称非布司他杂质K。</p>',
    },
    {
      group: '模型 · 能力',
      headline: 'AI 误读影像正在改变诊室',
      keyword: 'AI',
      summary: '患者带着 AI 的“确诊”进入诊室。',
      body: 'AI imaging body',
    },
  ]);
  const latestId = seedBriefing(daysAgo(1), [
    {
      group: 'Agent · 硬件标准',
      headline: 'MHS 尝试用统一驱动把 Agent 接口扩展到物理世界',
      keyword: 'MHS',
      summary: 'MHS 面临与 ROS、SiLA、OPC UA 重复的质疑。',
      body: 'MHS body',
    },
  ]);
  return { olderId, latestId };
}

describe('parseBriefingEntries', () => {
  it('recovers numbers, groups, headlines, bold keywords and summaries from a rendered body', () => {
    const content_md = renderDigestBody(
      [
        {
          item_id: 1,
          group: '科学 · 研究',
          headline: '霸王龙体温约 36℃',
          keyword: '霸王龙',
          summary: '第一句。\n第二句。',
          paragraph: 'p',
        },
        {
          item_id: 2,
          group: '科学 · 研究',
          headline: 'a_b*c 的[方括号]',
          summary: '含 *星号* 与 _下划线_。',
          paragraph: 'p',
        },
        { item_id: 3, group: '社会', headline: '斑马线：雨天变滑道', summary: '抗滑值低。', paragraph: 'p' },
      ],
      { briefingDate: '2026-09-20', telegraphUrl: 'https://telegra.ph/x', feedbackButtonLimit: 1 },
    );

    const entries = parseBriefingEntries({ id: 7, briefing_date: '2026-09-20', telegraph_url: null, content_md });

    expect(entries.map((e) => [e.number, e.group, e.headline, e.keyword])).toEqual([
      [1, '科学 · 研究', '霸王龙体温约 36℃', '霸王龙'],
      [2, '科学 · 研究', 'a_b*c 的[方括号]', null],
      [3, '社会', '斑马线：雨天变滑道', '斑马线'],
    ]);
    expect(entries[0].summary).toBe('第一句。\n第二句。');
    expect(entries[1].summary).toBe('含 *星号* 与 _下划线_。');
    expect(entries[2].summary).toBe('抗滑值低。');
  });
});

describe('phraseMatcher', () => {
  it('ignores case, width, spacing and emphasis between characters', () => {
    const matcher = phraseMatcher('杂质 k')!;
    expect(matcher.test('俗称非布司他杂质K。')).toBe(true);
    expect(matcher.test('处方药*杂质 K*，')).toBe(true);
    expect(matcher.test('杂质Ｋ'.normalize('NFKC'))).toBe(true);
    expect(matcher.test('杂质 J')).toBe(false);
    expect(phraseMatcher('  ')).toBeNull();
  });
});

describe('feedItemPlainText', () => {
  it('stays linear on a body full of unclosed angle brackets', () => {
    const body = '<a'.repeat(30_000);
    const started = performance.now();
    expect(feedItemPlainText(body)).toBe(body);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('drops tags, scripts and entities', () => {
    expect(feedItemPlainText('<style>p{}</style><p>甲&amp;乙</p><p>丙<br>丁</p><script>x()</script>')).toBe(
      '甲&乙\n丙\n丁',
    );
  });
});

describe('selectFeedChatBriefingContext', () => {
  it('shows the latest briefing and adds an older entry whose keyword the reader names', () => {
    const { olderId, latestId } = seedImpurityAndLatest();

    const context = selectFeedChatBriefingContext(db, '什么是杂质 k');

    expect(context.shown?.id).toBe(latestId);
    expect(context.relation).toBe('latest');
    expect(context.namedEntries.map((e) => [e.briefing_id, e.number])).toEqual([[olderId, 1]]);
  });

  it('does not treat a two-letter Latin keyword as a reference', () => {
    seedImpurityAndLatest();
    expect(selectFeedChatBriefingContext(db, 'AI 会怎样').namedEntries).toEqual([]);
  });

  it('shows the quoted briefing instead of the latest one', () => {
    const { olderId } = seedImpurityAndLatest();
    const context = selectFeedChatBriefingContext(db, '这条怎么回事', olderId);
    expect(context.shown?.id).toBe(olderId);
    expect(context.relation).toBe('quoted');
  });
});

const FEED_TOPIC = { platformId: 'telegram:-100', threadId: 'telegram:-100:337' };
const FEED_SESSION = { isFeedChannelSession: true, feedTopic: FEED_TOPIC };
const BACKEND_SESSION = { isFeedChannelSession: false, feedTopic: FEED_TOPIC };

describe('feedChatBriefingBlock', () => {
  function blockFor(
    kind: string,
    content: unknown,
    scope: typeof FEED_SESSION,
    address: { platformId: string; threadId: string | null } | null = null,
  ): string | null {
    return feedChatBriefingBlock(
      db,
      {
        id: 'm1',
        kind,
        content: JSON.stringify(content),
        platform_id: address?.platformId ?? null,
        thread_id: address?.threadId ?? null,
      },
      scope,
    );
  }

  it('gives a reader chat in the feed topic the latest briefing and the named older entry', () => {
    seedImpurityAndLatest();

    const block = blockFor(
      'chat-sdk',
      { text: '什么是杂质 k', reply: { status: 'topic_root', text: null } },
      FEED_SESSION,
    )!;

    expect(block).toContain('<feed_briefing_context>');
    expect(block).toContain('relation="latest"');
    expect(block).toContain('*MHS* 尝试用统一驱动');
    expect(block).toContain(`briefing_date="${daysAgo(28)}" number="1"`);
    expect(block).toContain('非布司他杂质 K');
    expect(block).toContain('search_feed_briefings');
  });

  it('gives nothing to chats outside the feed topic and to non-reader rows', () => {
    seedImpurityAndLatest();
    expect(blockFor('chat-sdk', { text: '什么是杂质 k' }, BACKEND_SESSION)).toBeNull();
    expect(blockFor('review-trigger', { mode: 'curator' }, FEED_SESSION)).toBeNull();
    expect(blockFor('task', { kind: 'hourly_score', prompt: 'score' }, BACKEND_SESSION)).toBeNull();
  });

  it('shows the quoted briefing when a later chunk of a split digest is quoted into the backend session', () => {
    const { olderId } = seedImpurityAndLatest();
    const block = blockFor(
      'chat-sdk',
      {
        text: '第 2 条说的是什么',
        reply: { status: 'resolved', text: '模型 · 能力\n2. AI 误读影像正在改变诊室\n患者带着 AI 的“确诊”进入诊室。' },
      },
      BACKEND_SESSION,
      FEED_TOPIC,
    );

    expect(block).toContain(`<briefing date="${daysAgo(28)}" relation="quoted"`);
    expect(findBriefingByQuotedText(db, '模型 · 能力\n2. AI 误读影像正在改变诊室')).toBe(olderId);
    expect(findBriefingByQuotedText(db, 'AI 误读')).toBeNull();
  });

  it('gives nothing to a backend-session chat addressed to another topic', () => {
    seedImpurityAndLatest();
    expect(
      blockFor('chat-sdk', { text: '什么是杂质 k' }, BACKEND_SESSION, {
        platformId: 'telegram:-100',
        threadId: 'telegram:-100:341',
      }),
    ).toBeNull();
  });

  it('gives a quoted digest reply task the quoted briefing, in any feed_intel session', () => {
    const { olderId } = seedImpurityAndLatest();

    const block = blockFor(
      'task',
      { kind: 'feedback_alpha', raw_text: '第 1 条是什么', digest_briefing_id: olderId },
      BACKEND_SESSION,
    )!;

    expect(block).toContain(`<briefing date="${daysAgo(28)}" relation="quoted"`);
    expect(block).toContain('1. 普通食品偷加处方药*杂质 K*');
  });
});

describe('searchBriefings and readFeedItemText', () => {
  it('finds the entry and its source item for a phrase typed differently', () => {
    const { olderId } = seedImpurityAndLatest();

    const result = searchBriefings(db, '杂质k', 30)!;

    expect(result.entries.map((e) => [e.briefing_id, e.number, e.headline])).toEqual([
      [olderId, 1, '普通食品偷加处方药杂质 K，7.48 元成本卖到 598 元'],
    ]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].briefing_id).toBe(olderId);
    expect(result.items[0].excerpt).toContain('非布司他杂质K');

    const item = readFeedItemText(db, result.items[0].item_id)!;
    expect(item.text).toBe('检测人员发现神秘物质就是非布司他异丙基衍生物，俗称非布司他杂质K。');
    expect(item.briefing_dates).toEqual([daysAgo(28)]);
    expect(item.url).toBe(`https://example.com/${daysAgo(28)}/0`);
  });

  it('lists an item linked to two briefings once', () => {
    const { olderId } = seedImpurityAndLatest();
    const [{ item_id }] = searchBriefings(db, '杂质k', 30)!.items;
    insertScore(db, { item_id, score: 9, in_pool: true, recommendation: 'r', model_used: 'test', tier: 1 });
    db.prepare("UPDATE feed_items SET status = 'scored' WHERE id = ?").run(item_id);
    const againId = insertBriefing(db, {
      briefing_date: daysAgo(2),
      sent_at: `${daysAgo(2)}T14:00:00.000Z`,
      content_md: '🗞 x\n\n*民生*\n1. 又见杂质 K\n复盘。',
      item_count: 1,
      exploration_count: 0,
    });
    markItemsBriefed(db, [item_id], againId);

    const items = searchBriefings(db, '杂质k', 30)!.items;
    expect(items.map((item) => [item.item_id, item.briefing_id])).toEqual([[item_id, againId]]);
    expect(againId).not.toBe(olderId);
  });

  it('respects the lookback window and rejects an empty phrase', () => {
    seedImpurityAndLatest();
    expect(searchBriefings(db, '杂质k', 7)!.entries).toEqual([]);
    expect(searchBriefings(db, ' ', 30)).toBeNull();
    expect(searchBriefings(db, '杂'.repeat(101), 30)).toBeNull();
    expect(readFeedItemText(db, 999_999)).toBeNull();
  });
});
