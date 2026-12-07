import { describe, it, expect } from 'vitest';
import {
  sanitizeTelegramLegacyMarkdown,
  sanitizeTelegramLegacyMarkdownWithSafety,
} from './telegram-markdown-sanitize.js';

describe('sanitizeTelegramLegacyMarkdown', () => {
  it('downgrades CommonMark **bold** to legacy *bold*', () => {
    expect(sanitizeTelegramLegacyMarkdown('**Host path**')).toBe('*Host path*');
  });

  it('downgrades CommonMark __bold__ to legacy _italic_', () => {
    expect(sanitizeTelegramLegacyMarkdown('__label__')).toBe('_label_');
  });

  it('leaves balanced legacy *bold* and _italic_ alone', () => {
    expect(sanitizeTelegramLegacyMarkdown('a *b* c _d_ e')).toBe('a *b* c _d_ e');
  });

  it('preserves inline code spans untouched', () => {
    const input = 'see `file_name.py` and `**not bold**` here';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe(input);
  });

  it('preserves fenced code blocks untouched', () => {
    const input = '```\nfoo_bar **baz**\n```';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe(input);
  });

  it('strips formatting chars on odd delimiter count (unbalanced *)', () => {
    expect(sanitizeTelegramLegacyMarkdown('a * b *c*')).toBe('a  b c');
  });

  it('strips formatting chars on odd delimiter count (unbalanced _)', () => {
    expect(sanitizeTelegramLegacyMarkdown('file_name has _one italic_')).toBe('filename has one italic');
  });

  it('strips brackets when unbalanced', () => {
    expect(sanitizeTelegramLegacyMarkdown('see [docs here')).toBe('see docs here');
  });

  it('leaves matched brackets (e.g. links) alone when counts balance', () => {
    const input = 'see [docs](https://example.com) for more';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe(input);
  });

  it('fixes the real failing message', () => {
    const input =
      'Sure! What do you want to mount, and where should it appear inside the container?\n\n' +
      '- **Host path** (on your machine): e.g. `~/projects/webapp`\n' +
      '- **Container path**: e.g. `workspace/webapp`\n' +
      '- **Read-only or read-write?**';
    const out = sanitizeTelegramLegacyMarkdown(input);
    expect(out).not.toContain('**');
    expect(out).toContain('*Host path*');
    expect(out).toContain('`~/projects/webapp`');
    expect((out.match(/\*/g) ?? []).length % 2).toBe(0);
  });

  it('is a no-op on empty string', () => {
    expect(sanitizeTelegramLegacyMarkdown('')).toBe('');
  });

  it('preserves underscores in a bare URL (widget id) despite odd delimiter count', () => {
    const input = 'Side-by-side viz\nhttp://127.0.0.1:3200/widget/widget_5863bfc2e6a068718e839cf7b3c57b94';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe(input);
  });

  it('protects a URL even when surrounding text is unbalanced and gets stripped', () => {
    const input = 'oops * unbalanced http://a.com/p_q_r';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe('oops  unbalanced http://a.com/p_q_r');
  });

  it('preserves underscores inside a markdown link URL', () => {
    const input = '[AI ladder](http://127.0.0.1:3200/widget/widget_5863bfc2e6a068718e839cf7b3c57b94)';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe(input);
  });

  it('replaces dash list bullets with • so the adapter does not re-emit `*` markers', () => {
    expect(sanitizeTelegramLegacyMarkdown('- one\n- two')).toBe('• one\n• two');
  });

  it('preserves indented list structure', () => {
    expect(sanitizeTelegramLegacyMarkdown('  - nested')).toBe('  • nested');
  });

  it('flattens Markdown horizontal rules (---, ***, ___)', () => {
    const input = 'before\n---\n***\n___\nafter';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe('before\n⎯⎯⎯\n⎯⎯⎯\n⎯⎯⎯\nafter');
  });

  it('leaves horizontal rules inside code blocks alone', () => {
    const input = '```\n---\n```';
    expect(sanitizeTelegramLegacyMarkdown(input)).toBe(input);
  });
});

describe('sanitizeTelegramLegacyMarkdownWithSafety', () => {
  const widgetUrl = 'http://192.0.2.10:3200/widget/widget_79674624d44e36d69d1f5e985e5f6f11';

  it('reports a restored widget URL as unsafe for parse_mode=Markdown', () => {
    const result = sanitizeTelegramLegacyMarkdownWithSafety(widgetUrl);
    expect(result.text).toBe(widgetUrl);
    expect(result.markdownSafe).toBe(false);
  });

  it('reports unsafe when a caption prefix precedes the widget link', () => {
    const input = `1/2 完整案卷\n先读完整事实，再决定是否修改。\n${widgetUrl}`;
    const result = sanitizeTelegramLegacyMarkdownWithSafety(input);
    expect(result.text).toBe(input);
    expect(result.markdownSafe).toBe(false);
  });

  it('reports safe for ordinary balanced text', () => {
    expect(sanitizeTelegramLegacyMarkdownWithSafety('**bold** and _italic_').markdownSafe).toBe(true);
    expect(sanitizeTelegramLegacyMarkdownWithSafety('no delimiters at all').markdownSafe).toBe(true);
  });

  it('reports safe for a URL whose underscores are already balanced', () => {
    expect(sanitizeTelegramLegacyMarkdownWithSafety('http://a.com/p_q_r').markdownSafe).toBe(true);
  });

  it('ignores delimiters inside code spans, which Telegram takes literally', () => {
    expect(sanitizeTelegramLegacyMarkdownWithSafety('run `widget_id` now').markdownSafe).toBe(true);
    expect(sanitizeTelegramLegacyMarkdownWithSafety('```\nwidget_id\n```').markdownSafe).toBe(true);
  });

  it('reports safe for empty input', () => {
    expect(sanitizeTelegramLegacyMarkdownWithSafety('')).toEqual({ text: '', markdownSafe: true });
  });

  it('reports safe once the balancing pass has stripped unbalanced prose delimiters', () => {
    const result = sanitizeTelegramLegacyMarkdownWithSafety('oops * unbalanced');
    expect(result.text).toBe('oops  unbalanced');
    expect(result.markdownSafe).toBe(true);
  });

  it('reports unsafe for an unbalanced bracket pair carried by a URL', () => {
    const result = sanitizeTelegramLegacyMarkdownWithSafety('http://a.com/x[y');
    expect(result.text).toBe('http://a.com/x[y');
    expect(result.markdownSafe).toBe(false);
  });
});
