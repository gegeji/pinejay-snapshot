import { describe, expect, it } from 'vitest';
import { excerpt, plainNoticeText, renderPlainNotice, renderPlainNoticeEdit } from './plain-notice.js';
import { assertReadable, internalWordingProblems, readabilityProblems } from './readability.js';

describe('readability checks', () => {
  it.each([
    ['a work item id', '关于 DEV-00000001 的确认'],
    ['a lower-case item id', '见 bug-12 的记录'],
    ['a condition id', '请确认 c5 是否满足'],
    ['a commit id', '提交 6d1f0a3 已上线'],
    ['a local address', '打开 http://127.0.0.1:3010/runtime'],
    ['a file path', '运行 scripts/recover-chronicle-fragments.ts 补录'],
    ['an absolute path', '文件在 /Users/someone/data/items.sqlite'],
    ['an event name', '出现 agent.sdk-error 三次'],
    ['an interface name', '调用 GET /api/runtime-board/issues'],
    ['a middle dot', '复盘建议 · 11 月'],
    ['an ellipsis', '原文开头…'],
  ])('flags %s', (_name, text) => {
    expect(readabilityProblems(text).length).toBeGreaterThan(0);
  });

  it('accepts plain notices, dates, amounts and public links', () => {
    for (const text of [
      '**请你看一下：私聊回复的实时预览**  \n在和助手的私聊里问一个长问题。',
      '2026-11-05 12:00 读数 3.8 mmol/L，低于 4.0。',
      '共 20261105 条记录，约 12 个。',
      '[查看依据](https://panel.example.test/runtime/problems)',
    ])
      expect(readabilityProblems(text, { maxLength: 200 })).toEqual([]);
  });

  it('limits length by characters and rejects empty text', () => {
    expect(readabilityProblems('字'.repeat(11), { maxLength: 10 })).toHaveLength(1);
    expect(readabilityProblems('   ')).toEqual(['empty']);
    expect(() => assertReadable('见 DEV-00000003')).toThrow('work item id');
  });

  it('checks wording alone for text that is limited elsewhere', () => {
    expect(internalWordingProblems('字'.repeat(5000))).toEqual([]);
  });
});

export const HOSTILE = '每日(深圳) [a] *x* _y_ `z` $1 <b>&</b> \\ http://evil.test/a www.evil.test';

describe('plain notice rendering', () => {
  const notice = {
    headline: `任务 ${HOSTILE}`,
    body: [`原文：${HOSTILE}`, '', '第二段'],
    buttons: [[{ text: '好', callbackData: 'x:y' }]],
  };

  it('bolds the headline in rich HTML and escapes outside text there', () => {
    const { reading_rich_html: html } = renderPlainNotice(notice);
    expect(
      html.startsWith(
        '<b>任务 每日(深圳) [a] *x* _y_ `z` $1 &lt;b&gt;&amp;&lt;/b&gt; \\ http://evil.test/a www.evil.test</b><br>',
      ),
    ).toBe(true);
    expect(html).not.toMatch(/<a[ >]/);
    expect(html).not.toContain('$$');
    expect(html).not.toContain('<b>&');
    expect(html).toContain('<br><br>第二段');
  });

  it('keeps the plain-text fallback free of any markup', () => {
    const { text } = renderPlainNotice(notice);
    expect(text).toBe(`任务 ${HOSTILE}\n原文：${HOSTILE}\n\n第二段`);
    expect(text).not.toContain('**');
    expect(text).not.toMatch(/[\u0002\u0003]/);
  });

  it('escapes every MarkdownV2 special character in the middle fallback', () => {
    const { reading_markdown_v2: v2 } = renderPlainNotice({ headline: HOSTILE });
    expect(v2).toBe(
      '*每日\\(深圳\\) \\[a\\] \\*x\\* \\_y\\_ \\`z\\` $1 <b\\>&</b\\> \\\\ http://evil\\.test/a www\\.evil\\.test*',
    );
  });

  it('strips the bold markers from outside text so it cannot add its own formatting', () => {
    const { reading_rich_html: html } = renderPlainNotice({ headline: 'h', body: ['a\u0002b\u0003c'] });
    expect(html).toBe('<b>h</b><br>abc');
  });

  it('carries the keyboard, empty when there are no buttons, so it takes the direct send path', () => {
    expect(renderPlainNotice(notice).inline_keyboard).toEqual([[{ text: '好', callback_data: 'x:y' }]]);
    expect(renderPlainNotice({ headline: 'h' }).inline_keyboard).toEqual([]);
  });

  it('builds the keyboard from callbacks and public links only, dropping empty rows', () => {
    const { inline_keyboard } = renderPlainNotice({
      headline: 'h',
      buttons: [
        [
          { text: '是', callbackData: 'x:y' },
          { text: '否', callbackData: 'x:n' },
        ],
        [{ text: '详情', url: undefined }],
        [{ text: '脚本', url: 'javascript:alert(1)' }],
        [{ text: '网页', url: 'https://panel.example.test/a' }],
      ],
    });
    expect(inline_keyboard).toEqual([
      [
        { text: '是', callback_data: 'x:y' },
        { text: '否', callback_data: 'x:n' },
      ],
      [{ text: '网页', url: 'https://panel.example.test/a' }],
    ]);
  });

  it('gives an edit the same three forms and the markup', () => {
    const edit = renderPlainNoticeEdit(notice);
    expect(edit.text).toBe(plainNoticeText(`\u0002任务 ${HOSTILE}\u0003\n原文：${HOSTILE}\n\n第二段`));
    expect(edit.rich_html).toBe(renderPlainNotice(notice).reading_rich_html);
    expect(edit.reply_markup.inline_keyboard).toHaveLength(1);
  });

  it('cuts a quotation at a character count with no ellipsis', () => {
    expect(excerpt('一二三 四五六\n七八九', 5)).toBe('一二三 四');
  });
});
