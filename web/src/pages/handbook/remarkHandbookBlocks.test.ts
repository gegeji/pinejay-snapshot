import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';

import { chapterOutline } from './handbookOutline';
import { chapterNumberFromPath, remarkHandbookBlocks } from './remarkHandbookBlocks';
import { remarkNormalizeCjkSoftBreaks } from './normalizeCjkSoftBreaks';

function html(markdown: string, chapterNumber: number | null = 1): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, [remarkHandbookBlocks, { chapterNumber }], remarkNormalizeCjkSoftBreaks],
      children: markdown,
    }),
  );
}

describe('remarkHandbookBlocks', () => {
  it('turns [!TIP] and [!WARNING] quotes into callouts without the marker', () => {
    const out = html('> [!TIP]\n> 一条消息算是完整送达。\n\n> [!WARNING]\n> 不要一上来就重启。');
    expect(out).toContain('<blockquote data-callout="tip">');
    expect(out).toContain('<blockquote data-callout="warning">');
    expect(out).not.toContain('[!TIP]');
    expect(out).toContain('一条消息算是完整送达。');
  });

  it('leaves an ordinary quote alone', () => {
    expect(html('> 普通引用')).toContain('<blockquote>');
  });

  it('marks a list whose every item opens with **term**： as a term list and splits the term out', () => {
    const out = html('- **收到的消息不丢**：消息先写进收件日志。\n- **同一条消息只记一次**：只有一行。');
    expect(out).toContain('<ul data-term-list="">');
    expect(out).toContain('<div data-term="">收到的消息不丢</div>');
    expect(out).toContain('<div data-term-body="">消息先写进收件日志。</div>');
    expect(out).not.toContain('：消息');
  });

  it('keeps a list ordinary when one item lacks the term lead', () => {
    const out = html('- **术语**：解释\n- 普通一项');
    expect(out).not.toContain('data-term-list');
    expect(out).toContain('<strong>术语</strong>');
  });

  it('marks ordered lists with bold leads as named steps', () => {
    const out = html('1. **消息有没有收到**：看会话视图。\n2. **有没有被丢弃**：看事件。');
    expect(out).toContain('<ol data-steps="">');
    expect(out).toContain('<div data-term="">消息有没有收到</div>');
  });

  it('numbers ## sections and figure fences in source order', () => {
    const md = [
      '# 标题',
      '## 用途',
      '```mermaid\nflowchart LR\nA --> B\n```',
      '## 工作方式',
      '```figure-tables\ncaption: x\ngroups: []\n```',
      '```bash\necho hi\n```',
    ].join('\n\n');
    const out = html(md, 6);
    expect(out).toContain('<h2 data-section-number="1">用途</h2>');
    expect(out).toContain('<h2 data-section-number="2">工作方式</h2>');
    expect(out).toContain('data-figure-number="6-1"');
    expect(out).toContain('data-figure-number="6-2"');
    expect(out.match(/data-figure-number/g)).toHaveLength(2);
  });

  it('adds no section number to a title that already starts with its own', () => {
    const out = html('## 1. 收件\n\n## 2、路由\n\n## 定时任务\n\n## 2026 年计划', 3);
    expect(out).toContain('<h2>1. 收件</h2>');
    expect(out).toContain('<h2>2、路由</h2>');
    expect(out).toContain('<h2 data-section-number="3">定时任务</h2>');
    expect(out).toContain('<h2 data-section-number="4">2026 年计划</h2>');
  });

  it('numbers figures without a chapter prefix and leaves sections unnumbered in unnumbered documents', () => {
    const out = html('## 一节\n\n```mermaid\nflowchart LR\nA --> B\n```', null);
    expect(out).not.toContain('data-section-number');
    expect(out).toContain('data-figure-number="1"');
  });
});

describe('chapterOutline numbering', () => {
  it('leaves out the number of a title that carries its own, as the page does', () => {
    const entries = chapterOutline('## 1. 收件\n\n## 2. 路由\n\n## 定时任务', true);
    expect(entries.map((e) => [e.title, e.number])).toEqual([
      ['1. 收件', null],
      ['2. 路由', null],
      ['定时任务', 3],
    ]);
  });
});

describe('chapterNumberFromPath', () => {
  it('reads the numeric file prefix', () => {
    expect(chapterNumberFromPath('chapters/06-chronicle-audit.md')).toBe(6);
    expect(chapterNumberFromPath('chapters/00-overview.md')).toBe(0);
    expect(chapterNumberFromPath('docs/learning/oauth-owner-race.md')).toBeNull();
  });
});

describe('chapterOutline', () => {
  it('lists ## and ### headings outside fences, numbering sections', () => {
    const md =
      '# 题\n\n## 用途和使用方式\n\n### 没收到回复时按顺序检查\n\n```markdown\n## 不是标题\n```\n\n## `inbound.db` 结构';
    expect(chapterOutline(md, true)).toEqual([
      {
        id: '用途和使用方式',
        title: '用途和使用方式',
        number: 1,
        children: [{ id: '没收到回复时按顺序检查', title: '没收到回复时按顺序检查', number: null, children: [] }],
      },
      { id: 'inbounddb-结构', title: 'inbound.db 结构', number: 2, children: [] },
    ]);
  });
});
