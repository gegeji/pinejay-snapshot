import { describe, expect, it } from 'vitest';

import {
  type DigestItem,
  escapeLegacyMarkdown,
  FEEDBACK_LEGEND,
  renderDigestBody,
  renderDigestRichBlocks,
  renderHeadlineWithKeyword,
} from './digest-render.js';

const ITEMS: DigestItem[] = [
  { item_id: 11, group: '模型 · 资本', headline: '智谱万亿估值', summary: '频道摘要一。', paragraph: 'p1' },
  { item_id: 12, group: '模型 · 资本', headline: 'GLM-5.2 出海', summary: '频道摘要二。', paragraph: 'p2' },
  { item_id: 13, group: '具身 · 机器人', headline: '泰山外骨骼', summary: '频道摘要三。', paragraph: 'p3' },
];

const BASE = { briefingDate: '2026-06-27', telegraphUrl: null, feedbackButtonLimit: 12 };

describe('renderDigestBody', () => {
  it('numbers items globally and renders each group heading once, contiguously', () => {
    const body = renderDigestBody(ITEMS, BASE);
    expect(body).toContain('🗞 *今日情报* · 6/27 · 共 3 条');
    expect(body).toContain(FEEDBACK_LEGEND);
    expect(body.match(/\*模型 · 资本\*/g)).toHaveLength(1);
    expect(body).toContain('*具身 · 机器人*');
    expect(body).toContain('1. 智谱万亿估值');
    expect(body).toContain('频道摘要一。');
    expect(body).toContain('2. GLM-5.2 出海');
    expect(body).toContain('3. 泰山外骨骼');
  });

  it('carries NO per-item 原文 link — those live on the Telegraph deep page', () => {
    expect(renderDigestBody(ITEMS, BASE)).not.toContain('原文↗');
  });

  it('includes the 📖 Telegraph link only when a url is provided', () => {
    const withUrl = renderDigestBody(ITEMS, { ...BASE, telegraphUrl: 'https://telegra.ph/x' });
    expect(withUrl).toContain('📖 [完整简报（段落版）↗](https://telegra.ph/x)');
    expect(renderDigestBody(ITEMS, BASE)).not.toContain('📖');
  });

  it('does not claim a twelve-item cutoff for the dynamic reader', () => {
    expect(renderDigestBody(ITEMS, BASE)).not.toContain('其余回复编号');
    const over = renderDigestBody(ITEMS, { ...BASE, feedbackButtonLimit: 2 });
    expect(over).not.toContain('前 2 条可一键反馈');
  });

  it('escapes MarkdownV1 metachars so prose can never break entity parsing', () => {
    expect(escapeLegacyMarkdown('a*b_c[d]`e')).toBe('a\\*b\\_c\\[d\\]\\`e');
    const body = renderDigestBody(
      [{ item_id: 1, group: 'g', headline: '价格 *暴跌* [x]', summary: '摘要 *也要* [转义]', paragraph: 'p' }],
      BASE,
    );
    expect(body).toContain('1. 价格 \\*暴跌\\* \\[x\\]');
    expect(body).toContain('摘要 \\*也要\\* \\[转义\\]');
  });

  it('bolds the agent keyword in place, even mid-headline', () => {
    const body = renderDigestBody(
      [{ item_id: 1, group: 'g', headline: 'OpenAI 发布 GPT-5.6 限量预览', paragraph: 'p', keyword: 'GPT-5.6' }],
      BASE,
    );
    expect(body).toContain('1. OpenAI 发布 *GPT-5.6* 限量预览');
  });
});

describe('renderHeadlineWithKeyword', () => {
  it('falls back to the pre-colon lead when no keyword is given', () => {
    expect(renderHeadlineWithKeyword('示例学者访谈：AI 不是泡沫')).toBe('*示例学者访谈*：AI 不是泡沫');
  });

  it('does not bold a long pre-colon clause (reads as a sentence, not a keyword)', () => {
    const long = 'Karpathy 的 65 行 CLAUDE.md 把约束代理写清楚：先问歧义';
    expect(renderHeadlineWithKeyword(long)).toBe(escapeLegacyMarkdown(long));
  });

  it('leaves a colon-less headline unbolded when no keyword is supplied', () => {
    expect(renderHeadlineWithKeyword('AI 进入广东制造业要重组流程而非堆应用')).toBe(
      escapeLegacyMarkdown('AI 进入广东制造业要重组流程而非堆应用'),
    );
  });

  it('ignores a keyword that is not a literal substring of the headline', () => {
    expect(renderHeadlineWithKeyword('泰山外骨骼', '景区')).toBe('泰山外骨骼');
  });
});

describe('renderDigestRichBlocks', () => {
  it('uses separate headings and ordered lists with explicit global values', () => {
    const blocks = renderDigestRichBlocks(ITEMS, {
      ...BASE,
      telegraphUrl: 'https://telegra.ph/digest',
    });

    expect(blocks).toEqual([
      { type: 'heading', size: 3, text: '🗞 今日情报 · 6/27 · 共 3 条' },
      { type: 'paragraph', text: FEEDBACK_LEGEND + '（见下方按钮）' },
      {
        type: 'paragraph',
        text: ['📖 ', { type: 'url', text: '完整简报（段落版）↗', url: 'https://telegra.ph/digest' }],
      },
      { type: 'heading', size: 5, text: '模型 · 资本' },
      {
        type: 'list',
        items: [
          {
            type: '1',
            value: 1,
            blocks: [
              { type: 'paragraph', text: '智谱万亿估值' },
              { type: 'paragraph', text: '频道摘要一。' },
            ],
          },
          {
            type: '1',
            value: 2,
            blocks: [
              { type: 'paragraph', text: 'GLM-5.2 出海' },
              { type: 'paragraph', text: '频道摘要二。' },
            ],
          },
        ],
      },
      { type: 'heading', size: 5, text: '具身 · 机器人' },
      {
        type: 'list',
        items: [
          {
            type: '1',
            value: 3,
            blocks: [
              { type: 'paragraph', text: '泰山外骨骼' },
              { type: 'paragraph', text: '频道摘要三。' },
            ],
          },
        ],
      },
    ]);
  });

  it('encodes keyword emphasis as RichTextBold rather than Markdown delimiters', () => {
    const blocks = renderDigestRichBlocks(
      [
        {
          item_id: 1,
          group: '模型',
          headline: 'OpenAI 发布 GPT-5.6 限量预览',
          summary: '这是频道摘要。',
          paragraph: 'p',
          keyword: 'GPT-5.6',
        },
        { item_id: 2, group: '模型', headline: '示例学者访谈：AI 不是泡沫', paragraph: 'p' },
      ],
      BASE,
    );
    const list = blocks.find((block) => block.type === 'list');
    expect(list).toEqual({
      type: 'list',
      items: [
        {
          type: '1',
          value: 1,
          blocks: [
            {
              type: 'paragraph',
              text: ['OpenAI 发布 ', { type: 'bold', text: 'GPT-5.6' }, ' 限量预览'],
            },
            { type: 'paragraph', text: '这是频道摘要。' },
          ],
        },
        {
          type: '1',
          value: 2,
          blocks: [
            {
              type: 'paragraph',
              text: [{ type: 'bold', text: '示例学者访谈' }, '：AI 不是泡沫'],
            },
          ],
        },
      ],
    });
  });

  it('does not append the retired feedback cutoff footer', () => {
    const blocks = renderDigestRichBlocks(ITEMS, { ...BASE, feedbackButtonLimit: 2 });
    expect(blocks.some((block) => block.type === 'footer')).toBe(false);
  });

  it('preserves double-digit global numbering across changing groups', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      item_id: index + 1,
      group: index < 2 ? '第一组' : index < 9 ? '第二组' : '第三组',
      headline: `条目 ${index + 1}`,
      paragraph: 'p',
    }));
    const values = renderDigestRichBlocks(many, BASE)
      .filter((block) => block.type === 'list')
      .flatMap((block) => block.items.map((item) => item.value));
    expect(values).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});
