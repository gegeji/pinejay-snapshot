import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { applyMigrations } from '../feeds/migrations/index.js';
import {
  buildEmailDigestCards,
  buildEmailDigestReaderKeyboard,
  createEmailDigestReader,
  parseEmailReaderCallbackData,
  readEmailDigestReader,
  renderEmailDigestReaderPage,
} from './telegram-reader.js';

describe('email Telegram reader', () => {
  it('turns a digest into overview plus item cards without preserving wrapping code fences', () => {
    const cards = buildEmailDigestCards(`
\`\`\`markdown
邮件摘要

1. DSA PQE/TPE proposal
   截止临近，需要确认。

2. VecBench
   High signal, filtered vector search benchmark.
\`\`\`
`);

    expect(cards[0]).toMatchObject({ title: '总览' });
    expect(cards[1]).toMatchObject({
      title: 'DSA PQE/TPE proposal',
      body: expect.stringContaining('截止临近'),
    });
    expect(cards[2]).toMatchObject({
      title: 'VecBench',
      body: expect.stringContaining('High signal'),
    });
    expect(cards.map((card) => card.body).join('\n')).not.toContain('```');
  });

  it('pins a leading banner preamble to the top of the 总览 entry page', () => {
    const cards = buildEmailDigestCards(
      [
        '⚠️ 积压补发 · 最早收于 7 天前 · 部分内容可能已过期',
        '',
        '### 需要处理 / 复核',
        '- Atlassian token 即将过期',
        '',
        '### 学校 / 活动',
        '- INNOTECH（积压，建议复核）',
      ].join('\n'),
    );

    expect(cards[0]).toMatchObject({ title: '总览' });
    expect(cards[0]!.body.startsWith('⚠️ 积压补发 · 最早收于 7 天前')).toBe(true);
    expect(cards[0]!.body).toContain('1.');
    expect(cards.some((c) => c.title.includes('积压补发'))).toBe(false);
  });

  it('folds a nested digest list into one card per top-level section, not per bullet', () => {
    const cards = buildEmailDigestCards(
      [
        '## 学术/研究更新',
        '',
        '- **ACM Digital Library（2026-05-24 07:40 UTC）｜检索词：approximate nearest neighbor search**',
        '  - **Through the Lens of Hubness**（Xiaoliang Xu）',
        '    - 解释 graph-based ANNS 的长尾延迟来源是 hubness。',
        '  - **FAVOR: Efficient Filter-Agnostic Vector ANNS**（Junjie Song）',
        '    - 面向带属性过滤的 hybrid query。',
        '',
        '- **Google 学术搜索快讯（2026-05-24 08:58 UTC）｜Jiadong Xie**',
        '  - **Leveraging I/O Stalls for Efficient Scheduling in ANNS**（J Zhang；arXiv:2605.19335）',
        '    - 讨论磁盘型 ANNS 在查询与更新并发下的 I/O stall 调度优化。',
      ].join('\n'),
    );

    expect(cards).toHaveLength(3);
    expect(cards[0]).toMatchObject({ title: '总览' });

    const xie = cards.find((c) => c.title.includes('Jiadong Xie'));
    expect(xie).toBeDefined();
    expect(xie!.title).toContain('学术/研究更新 ·');
    expect(xie!.body).toContain('Leveraging I/O Stalls');
    expect(xie!.body).toContain('I/O stall 调度优化');
    for (const card of cards.slice(1)) {
      expect(card.body.trim().length).toBeGreaterThan(card.title.length - 40);
    }
  });

  it('keeps **bold** titles as Telegram Markdown *bold* instead of stripping them', () => {
    const cards = buildEmailDigestCards(
      [
        '## 学术/研究更新',
        '',
        '- **Google 学术搜索快讯（2026-05-24 08:58 UTC）｜Jiadong Xie**',
        '  - **Leveraging I/O Stalls for Efficient Scheduling in ANNS**（J Zhang；arXiv:2605.19335）',
        '    - 讨论磁盘型 ANNS 的 I/O stall 调度优化。',
      ].join('\n'),
    );
    const section = cards.find((c) => c.title.includes('Jiadong Xie'))!;
    expect(section.title).toContain('*Google 学术搜索快讯（2026-05-24 08:58 UTC）｜Jiadong Xie*');
    expect(section.body).toContain('*Leveraging I/O Stalls for Efficient Scheduling in ANNS*');
    expect(cards.map((c) => `${c.title}\n${c.body}`).join('\n')).not.toContain('**');
    for (const card of cards) {
      expect((card.title.match(/\*/g) ?? []).length % 2).toBe(0);
      expect((card.body.match(/\*/g) ?? []).length % 2).toBe(0);
    }
  });

  it('stores cards and renders navigable Telegram pages', () => {
    const db = new Database(':memory:');
    applyMigrations(db);

    const reader = createEmailDigestReader(db, {
      logicalChannelId: 'email-digest',
      contentMd: ['邮件摘要', '', '1. 第一条', '说明一', '', '2. 第二条', '说明二'].join('\n'),
      now: '2026-06-02T10:00:00.000Z',
    });

    const restored = readEmailDigestReader(db, reader.id)!;
    expect(restored.cards).toHaveLength(3);
    expect(renderEmailDigestReaderPage(restored, 1)).toContain('当前 2 / 3');
    expect(renderEmailDigestReaderPage(restored, 1)).toContain('第一条');
    expect(
      buildEmailDigestReaderKeyboard(restored, 1)
        .flat()
        .map((button) => button.callback_data),
    ).toEqual([`emr:${reader.id}:0`, `emr:${reader.id}:2`, `emr:${reader.id}:close`]);
    expect(parseEmailReaderCallbackData(`emr:${reader.id}:2`)).toEqual({ readerId: reader.id, page: 2 });
  });
});
