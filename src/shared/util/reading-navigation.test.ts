import { describe, expect, it } from 'vitest';
import {
  formatReadingText,
  initialReadingPosition,
  moveReadingPosition,
  readingBold,
  readingPages,
  readingPlainValue,
  readingTextFromLegacyMarkdown,
  readingRanges,
  renderReading,
  type ReadingDocument,
} from './reading-navigation.js';
const document = (n: number): ReadingDocument => ({
  id: 'frd_test',
  title: '测试',
  overview: '总览',
  items: Array.from({ length: n }, (_, i) => ({
    id: String(i),
    ordinal: i + 1,
    title: `条目 ${i + 1}`,
    body: '甲'.repeat(7000) + '尾',
    original: '乙'.repeat(151000) + '原文尾',
    sourceIds: [i],
  })),
});
describe('shared reading navigation', () => {
  it('pages oversized overviews, shortens directory labels and retains full titles in detail', () => {
    const doc = document(100);
    doc.overview = '完整日报'.repeat(2000) + '日报尾';
    doc.items.forEach((item) => {
      item.title = '长标题'.repeat(150) + '标题尾';
    });
    let position = initialReadingPosition();
    expect(Array.from(renderReading(doc, position).text).length).toBeLessThan(4096);
    position = moveReadingPosition(doc, position, 'overviewpage', readingPages(doc.overview).length - 1);
    expect(renderReading(doc, position).text).toContain('日报尾');
    position = moveReadingPosition(doc, position, 'directory', 0);
    expect(Array.from(renderReading(doc, position).text).length).toBeLessThan(4096);
    position = moveReadingPosition(doc, position, 'item', 1);
    expect(renderReading(doc, position).text).toContain('标题尾');
    doc.overviewFirst = true;
    doc.items = [doc.items[0]];
    position = moveReadingPosition(doc, position, 'overview', 0);
    expect(renderReading(doc, position).text).toContain('完整日报');
  });
  it('keeps paper directory controls separate from the long parent body pages', () => {
    const doc = document(1);
    doc.items[0].children = [{ title: '论文甲', body: '论文正文' }];
    let position = moveReadingPosition(doc, initialReadingPosition(), 'children', 0);
    const rendered = renderReading(doc, position);
    expect(rendered.text).toContain('1. 论文甲');
    expect(rendered.keyboard.flat().map((button) => button.text)).not.toContain('正文页码');
    expect(rendered.keyboard.flat().map((button) => button.text)).not.toContain('下一页');
    position = moveReadingPosition(doc, position, 'child', 0);
    expect(renderReading(doc, position).text).toContain('论文正文');
    position = moveReadingPosition(doc, position, 'summary', 0);
    expect(
      renderReading(doc, position)
        .keyboard.flat()
        .map((button) => button.text),
    ).toContain('正文页码');
  });
  for (const n of [0, 1, 7, 10, 11, 12, 20, 21, 23, 24, 25, 30, 31, 50, 51, 100])
    it(`covers exactly ${n} items`, () => {
      const ranges = readingRanges(n);
      expect(
        ranges.flatMap((range) => Array.from({ length: range.end - range.start + 1 }, (_, i) => range.start + i)),
      ).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      if (n) expect(ranges.at(-1)?.end).toBe(n);
      const doc = document(n);
      const overview = renderReading(doc, initialReadingPosition());
      if (n <= 1) expect(overview.keyboard.flat().some((button) => /^\d/.test(button.text))).toBe(false);
      for (let i = 1; i <= n; i++) {
        const position = moveReadingPosition(doc, initialReadingPosition(), 'item', i);
        const rendered = renderReading(doc, position);
        expect(rendered.text).toContain(`第 ${i} / ${n} 项`);
        expect(rendered.keyboard.flat().every((button) => Buffer.byteLength(button.callback_data) <= 64)).toBe(true);
      }
    });
  it('retains every code point and keeps original pagination and collapse position', () => {
    const doc = document(23);
    expect(readingPages(doc.items[0].body).join('')).toBe(doc.items[0].body);
    let position = moveReadingPosition(doc, initialReadingPosition(), 'item', 17);
    position = moveReadingPosition(doc, position, 'original', 0);
    position = moveReadingPosition(doc, position, 'pages', 0);
    position = moveReadingPosition(doc, position, 'pagegroup', 5);
    expect(renderReading(doc, position).keyboard.flat().length).toBeLessThan(25);
    position = moveReadingPosition(doc, position, 'page', 50);
    expect(renderReading(doc, position).text).toContain('原文尾');
    const collapsed = moveReadingPosition(doc, position, 'collapse', 0);
    expect(moveReadingPosition(doc, collapsed, 'resume', 0)).toMatchObject({ view: 'original', page: 50, item: 16 });
    expect(moveReadingPosition(doc, position, 'directory', 1).group).toBe(1);
  });
});

describe('reader text formats', () => {
  it('escapes content for each format and keeps only the bold markup', () => {
    const text = `${readingBold('标题 a_b')}\n价格 $4 *星号* 1 < 2 & 3\n# 不是标题`;
    expect(formatReadingText(text, 'html')).toBe('<b>标题 a_b</b><br>价格 $4 *星号* 1 &lt; 2 &amp; 3<br># 不是标题');
    expect(formatReadingText(text, 'markdownV2')).toBe('*标题 a\\_b*\n价格 $4 \\*星号\\* 1 < 2 & 3\n\\# 不是标题');
    expect(formatReadingText(text, 'plain')).toBe('标题 a_b\n价格 $4 *星号* 1 < 2 & 3\n# 不是标题');
  });

  it('never lets content introduce bold markers', () => {
    expect(readingBold('a\u0002b\u0003c')).toBe('\u0002abc\u0003');
    expect(readingPlainValue('x\u0002y\u0003')).toBe('xy');
  });

  it('closes and reopens a bold span cut by a page boundary', () => {
    const pages = readingPages(`${readingBold('粗'.repeat(5))}尾`, 3);
    expect(pages.map((page) => formatReadingText(page, 'html'))).toEqual(['<b>粗粗</b>', '<b>粗粗粗</b>', '尾']);
    expect(pages.map((page) => formatReadingText(page, 'plain')).join('')).toBe('粗粗粗粗粗尾');
  });

  it('bolds the document and item titles and shows the item label before its ordinal', () => {
    const doc = { ...document(2), textFormat: 'reader' as const };
    doc.items[0].label = '📌 待处理';
    doc.items[0].body = `${readingBold('发件人：')} a@example.test`;
    const position = moveReadingPosition(doc, initialReadingPosition(), 'item', 1);
    const html = formatReadingText(renderReading(doc, position).text, 'html');
    expect(html).toBe(
      '<b>测试</b><br>📌 待处理 · 第 1 / 2 项<br><br><b>条目 1</b><br><br><b>发件人：</b> a@example.test',
    );
  });
});

describe('legacy Markdown documents', () => {
  it('converts legacy Telegram Markdown to reader text', () => {
    const text = readingTextFromLegacyMarkdown(
      '🗞 *今日情报* · 10/5 📖 [完整简报（段落版）↗](https://telegra.ph/x)\n*科技*\n1. *AI*\\_model 发布 _斜体_ `code` 5 * 3',
    );
    expect(formatReadingText(text, 'html')).toBe(
      '🗞 <b>今日情报</b> · 10/5 📖 完整简报（段落版）↗ https://telegra.ph/x<br><b>科技</b><br>1. <b>AI</b>_model 发布 斜体 code 5 * 3',
    );
  });

  it('keeps bare URLs intact, including paired underscores, and reads **bold** as bold', () => {
    const text = readingTextFromLegacyMarkdown(
      '来源：https://mp.weixin.qq.com/s?__biz=MzA_x&chksm=ab_cd 和 https://example.com/a_b_c\n**重点**',
    );
    expect(formatReadingText(text, 'plain')).toBe(
      '来源：https://mp.weixin.qq.com/s?__biz=MzA_x&chksm=ab_cd 和 https://example.com/a_b_c\n重点',
    );
    expect(formatReadingText(text, 'html')).toContain('<br><b>重点</b>');
  });

  it('shows a feed item source link unchanged on its detail page', () => {
    const doc = document(1);
    doc.items[0].body = '段落正文\n\n来源：示例\n\nhttps://example.com/path_with_two_parts';
    const position = moveReadingPosition(doc, initialReadingPosition(), 'item', 1);
    expect(formatReadingText(renderReading(doc, position).text, 'plain')).toContain(
      'https://example.com/path_with_two_parts',
    );
  });

  it('renders a feed overview stored as legacy Markdown with its bold, not its symbols', () => {
    const doc = document(2);
    doc.overview = '*今日情报*\n[链接](https://example.com/a_b)';
    const html = formatReadingText(renderReading(doc, initialReadingPosition()).text, 'html');
    expect(html).toContain('<b>今日情报</b><br>链接 https://example.com/a_b');
    expect(html).not.toContain('*');
  });

  it('leaves reader-format documents untouched', () => {
    const doc = { ...document(2), textFormat: 'reader' as const, overview: '5 * 3 和 *不是粗体*' };
    expect(formatReadingText(renderReading(doc, initialReadingPosition()).text, 'plain')).toContain(
      '5 * 3 和 *不是粗体*',
    );
  });
});

describe('grouped documents', () => {
  const grouped = (): ReadingDocument => ({
    ...document(25),
    textFormat: 'reader',
    overviewFirst: true,
    groups: [
      { label: '📌 待处理', start: 1, end: 3 },
      { label: '📰 值得了解', start: 4, end: 25 },
    ],
    appendix: { label: '🗂 略过清单', entries: Array.from({ length: 12 }, (_, i) => `略过 ${i + 1}`) },
  });
  const actions = (keyboard: Array<Array<{ text: string; callback_data: string }>>) =>
    keyboard.flat().map((b) => `${b.text}=${b.callback_data.split(':').slice(2).join(':')}`);

  it('offers a button per group and the appendix on the overview, instead of global ranges', () => {
    const rendered = renderReading(grouped(), initialReadingPosition());
    expect(actions(rendered.keyboard)).toEqual([
      '📌 待处理 3=category:0',
      '📰 值得了解 22=category:1',
      '🗂 略过清单 12=appendix:0',
      '收起=collapse:0',
    ]);
  });

  it('opens a group directory paged within the group and returns to it from an item', () => {
    const doc = grouped();
    let position = moveReadingPosition(doc, initialReadingPosition(), 'category', 1);
    let rendered = renderReading(doc, position);
    expect(formatReadingText(rendered.text, 'plain').split('\n')[0]).toBe('测试 · 📰 值得了解');
    expect(actions(rendered.keyboard)).toContain('下一页=categorypage:1');
    expect(actions(rendered.keyboard)).toContain('4=item:4');
    position = moveReadingPosition(doc, position, 'categorypage', 2);
    rendered = renderReading(doc, position);
    expect(actions(rendered.keyboard).filter((a) => a.includes('=item:'))).toEqual(['24=item:24', '25=item:25']);
    position = moveReadingPosition(doc, position, 'item', 25);
    expect(actions(renderReading(doc, position).keyboard)).toContain('目录=category:1');
    expect(moveReadingPosition(doc, position, 'category', 1)).toMatchObject({
      view: 'directory',
      category: 1,
      group: 2,
    });
  });

  it('pages the appendix ten entries at a time', () => {
    const doc = grouped();
    const position = moveReadingPosition(doc, initialReadingPosition(), 'appendix', 1);
    const rendered = renderReading(doc, position);
    expect(formatReadingText(rendered.text, 'plain')).toBe('测试 · 🗂 略过清单\n第 2 / 2 页\n\n略过 11\n\n略过 12');
    expect(actions(rendered.keyboard)).toContain('上一页=appendix:0');
  });

  it('shows an overview and the appendix for a document with no items', () => {
    const doc = { ...grouped(), items: [], groups: [] };
    expect(actions(renderReading(doc, initialReadingPosition()).keyboard)).toContain('🗂 略过清单 12=appendix:0');
  });
});
