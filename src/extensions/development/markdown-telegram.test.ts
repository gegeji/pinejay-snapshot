import { describe, expect, it } from 'vitest';
import { markdownBlocks, markdownChapters, paginateBlocks, renderTelegramBlocks } from './markdown-telegram.js';

const render = (source: string) => renderTelegramBlocks(markdownBlocks(source));
describe('approval Markdown rendering', () => {
  it('renders styled text and escapes each fallback independently', () => {
    const result = render('## A & B\n\n**bold** *italic* ~~gone~~ `a < b`\nnext!');
    expect(result.text).toBe('A & B\n\nbold italic gone a < b\nnext!');
    expect(result.html).toContain('<b>A &amp; B</b>');
    expect(result.html).toContain('<code>a &lt; b</code>');
    expect(result.markdownV2).toContain('*bold* _italic_ ~gone~ `a < b`\nnext\\!');
  });
  it('renders tables as one quoted row per record and preserves nested lists', () => {
    const result = render('| Name | State |\n|---|---|\n| **one** | ready |\n| two | done |\n\n- outer\n  - inner');
    expect(result.text).toBe('│ Name：one；State：ready\n│ Name：two；State：done\n\n• outer\n　• inner');
    expect(result.html).toContain('<blockquote>Name：<b>one</b>；State：ready<br>Name：two；State：done</blockquote>');
    expect(result.markdownV2).toContain('>Name：*one*；State：ready');
  });
  it('resolves reference links and images but rejects active schemes and raw markup', () => {
    const result = render(
      '[guide][ref] ![chart][ref] [unsafe](javascript:alert)\n\n[ref]: https://example.com/a?x=1&y=2\n\n<script>alert(1)</script>',
    );
    expect(result.html).toContain('<a href="https://example.com/a?x=1&amp;y=2">guide</a>');
    expect(result.html).toContain('>chart</a>');
    expect(result.html).not.toMatch(/<script|javascript:|<img/);
    expect(result.text).toContain('guide chart unsafe');
  });
  it('splits chapters only at level two headings and ignores fenced heading text', () => {
    expect(
      markdownChapters('intro\n\n## First\n\n```\n## not a chapter\n```\n\n### subsection\n\n## Last', 'Plan').map(
        (c) => c.title,
      ),
    ).toEqual(['Plan', 'First', 'Last']);
  });
  it('keeps tables, lists and code intact when each fits on a page', () => {
    const blocks = markdownBlocks(
      'a'.repeat(80) + '\n\n- one\n- two\n\n```js\na()\nb()\n```\n\n| Name |\n|---|\n| value |',
    );
    const pages = paginateBlocks('Plan', blocks, 100);
    for (const block of blocks) expect(pages.some((page) => page.blocks.includes(block))).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages)
      expect(Array.from(renderTelegramBlocks(page.blocks).text).length).toBeLessThanOrEqual(100);
  });
  it('splits an oversized code block at lines and closes every fallback fence', () => {
    const pages = paginateBlocks(
      'Code',
      markdownBlocks('```ts\n' + Array.from({ length: 60 }, (_, i) => `line${i} = "<&>";`).join('\n') + '\n```'),
      180,
    );
    expect(pages.length).toBeGreaterThan(3);
    const bodies: string[] = [];
    for (const page of pages) {
      const result = renderTelegramBlocks(page.blocks);
      expect(result.text.length).toBeLessThanOrEqual(180);
      expect(result.html).toMatch(/<pre><code class="language-ts">[\s\S]*<\/code><\/pre>/);
      expect(result.markdownV2.match(/```/g)).toHaveLength(2);
      for (const block of page.blocks) if (block.kind === 'code') bodies.push(...block.lines);
    }
    expect(bodies).toHaveLength(60);
  });
  it('splits long Unicode lines without losing characters', () => {
    const source = '😀'.repeat(6000);
    const pages = paginateBlocks('Emoji', markdownBlocks(source));
    const text = pages
      .flatMap((page) => page.blocks.filter((block) => block.kind === 'text' && !block.heading))
      .map((block) => renderTelegramBlocks([block]).text)
      .join('')
      .replaceAll('\n', '');
    expect(text).toBe(source);
    for (const page of pages)
      expect(Array.from(renderTelegramBlocks(page.blocks).text).length).toBeLessThanOrEqual(1800);
  });
  it('caps escaped HTML as well as visible text for heavily linked input', () => {
    const source = Array.from(
      { length: 90 },
      (_, i) => `[${i % 2 ? '**a**' : '*b*'}](https://example.com/${'x'.repeat(1700)}/${i})`,
    ).join('');
    const pages = paginateBlocks('Links', markdownBlocks(source));
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const result = renderTelegramBlocks(page.blocks);
      expect(result.html.length).toBeLessThanOrEqual(30000);
      expect(result.text.length).toBeLessThanOrEqual(1800);
    }
  });
});
