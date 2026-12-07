import { describe, expect, it } from 'vitest';

import {
  compactTelegramTables,
  compileTelegramRichMarkdown,
  degradeTelegramRichBlocks,
  escapeTelegramRichHtml,
  isTelegramRichFormattingRejection,
  isTelegramRichMediaRejection,
  normalizeTelegramMathDelimiters,
  replaceTelegramRemoteMediaWithLinks,
} from './telegram-rich-message.js';

const OFFICIAL_RICH_FORMAT_MATRIX = `# Heading

**bold** __bold__ *italic* _italic_ ~~strike~~ ==marked== ||spoiler|| \`code\`
[link](https://t.me/) [mail](mailto:user@example.com) [phone](tel:+123456789)
![emoji](tg://emoji?id=5368324170671202286) ![time](tg://time?unix=1647531900&format=wDT)

\`\`\`ts
const value = "\\(not math\\)";
\`\`\`

---
- unordered
1. ordered
- [x] complete
> nested
>> quotation

| A | B |
| :- | -: |
| 1 | 2 |

Inline $x^2$ and display:
$$E=mc^2$$

\`\`\`math
x^2 + y^2
\`\`\`

Footnote[^1]
[^1]: note

<details open><summary>More</summary>Body</details>
<a name="section"></a><a href="#section">anchor</a>
<tg-reference name="r">source</tg-reference>
![](https://example.com/image.png)
<video src="https://example.com/video.mp4"></video>
<audio src="https://example.com/audio.mp3"></audio>
<tg-collage>![](https://example.com/a.png)\n![](https://example.com/b.png)</tg-collage>
<tg-slideshow>![](https://example.com/a.png)\n![](https://example.com/b.png)</tg-slideshow>`;

describe('compileTelegramRichMarkdown', () => {
  it('preserves the official rich-format matrix verbatim', () => {
    const compiled = compileTelegramRichMarkdown(OFFICIAL_RICH_FORMAT_MATRIX);
    expect(compiled.markdown).toBe(OFFICIAL_RICH_FORMAT_MATRIX);
    expect(compiled.plainMarkdown).toContain('**More**\n\nBody');
    expect(compiled.plainMarkdown).not.toContain('<details');
  });

  it('writes pipe tables as compact tables only when asked, keeping the pipe form for the retry', () => {
    const table = '| A | B |\n| :- | -: |\n| 1 | 2 |';
    const compiled = compileTelegramRichMarkdown(`${table}\n`, { compactTables: true });
    expect(compiled.markdown).toBe(
      '<table compact>\n<tr><th align="left">A</th><th align="right">B</th></tr>\n<tr><td align="left">1</td><td align="right">2</td></tr>\n</table>\n',
    );
    expect(compiled.plainMarkdown).toBe(`${table}\n`);
    expect(compileTelegramRichMarkdown(`${table}\n`).markdown).toBe(`${table}\n`);
  });

  it('offers no plain retry when the message has no collapsible block or table', () => {
    expect(compileTelegramRichMarkdown('# Title\n\ntext').plainMarkdown).toBeNull();
  });

  it('normalizes common inline and display LaTeX delimiters', () => {
    expect(normalizeTelegramMathDelimiters('inline \\(x+1\\), display \\[y^2\\].')).toBe(
      'inline $x+1$, display $$y^2$$.',
    );
  });

  it('does not rewrite aliases inside inline or fenced code', () => {
    const source = 'Use `\\(x\\)` here.\n```md\n\\[y\\]\n```\nThen \\(z\\).';
    expect(normalizeTelegramMathDelimiters(source)).toBe('Use `\\(x\\)` here.\n```md\n\\[y\\]\n```\nThen $z$.');
  });

  it('leaves escaped and unbalanced aliases untouched', () => {
    expect(normalizeTelegramMathDelimiters('escaped \\\\(x\\) and open \\(y')).toBe('escaped \\\\(x\\) and open \\(y');
  });

  it('counts Unicode codepoints and provides parser-safe HTML fallback', () => {
    const result = compileTelegramRichMarkdown('<b>😀 & \\(x\\)</b>');
    expect(result.markdown).toBe('<b>😀 & $x$</b>');
    expect(result.codepoints).toBe(Array.from(result.markdown).length);
    expect(result.fallbackHtml).toBe('&lt;b&gt;😀 &amp; $x$&lt;/b&gt;');
  });

  it('converts remote media blocks to links while preserving surrounding Rich Markdown', () => {
    const source = `# Lesson

![](https://www.artic.edu/iiif/2/34f09257-4c7f-3421-7396-e9dba321258a/full/843,/0/default.jpg)
![Willow study](https://example.com/willow.jpg "Museum caption")
<img src="https://example.com/room.jpg" alt="The room"/>
<video src='https://example.com/clip.mp4'></video>
<tg-collage>
![](https://example.com/detail.jpg)
</tg-collage>

**Keep this formatting.**`;

    expect(replaceTelegramRemoteMediaWithLinks(source)).toEqual({
      changed: true,
      markdown: `# Lesson

[Media](https://www.artic.edu/iiif/2/34f09257-4c7f-3421-7396-e9dba321258a/full/843,/0/default.jpg)
[Willow study](https://example.com/willow.jpg)
[The room](https://example.com/room.jpg)
[Media](https://example.com/clip.mp4)
[Media](https://example.com/detail.jpg)

**Keep this formatting.**`,
    });
  });

  it('does not rewrite media-like examples in code or non-HTTP Telegram entities', () => {
    const source = `Inline \`![](https://example.com/inline.jpg)\` stays.

\`\`\`md
![](https://example.com/fenced.jpg)
<img src="https://example.com/fenced-html.jpg"/>
\`\`\`

![emoji](tg://emoji?id=123)
[ordinary](https://example.com/page)`;

    expect(replaceTelegramRemoteMediaWithLinks(source)).toEqual({ changed: false, markdown: source });
  });

  it('precompiles media-free Markdown and HTML only when remote media is present', () => {
    const withMedia = compileTelegramRichMarkdown('## Lesson\n\n![](https://example.com/image.jpg)\n\n**Body**');
    expect(withMedia.mediaFallbackMarkdown).toBe('## Lesson\n\n[Media](https://example.com/image.jpg)\n\n**Body**');
    expect(withMedia.mediaFallbackHtml).toBe('## Lesson\n\n[Media](https://example.com/image.jpg)\n\n**Body**');

    const withoutMedia = compileTelegramRichMarkdown('## Lesson\n\n**Body**');
    expect(withoutMedia.mediaFallbackMarkdown).toBeNull();
    expect(withoutMedia.mediaFallbackHtml).toBeNull();
  });
});

describe('rich fallback classification', () => {
  it('recognizes parser and URL failures without treating permissions as formatting', () => {
    expect(isTelegramRichFormattingRejection('Bad Request: RICH_MESSAGE_URL_INVALID')).toBe(true);
    expect(isTelegramRichFormattingRejection("Bad Request: can't parse rich message")).toBe(true);
    expect(isTelegramRichFormattingRejection('Forbidden: bot was blocked by the user')).toBe(false);
  });

  it('classifies only definite missing-media rich rejections as media failures', () => {
    expect(isTelegramRichMediaRejection('Bad Request: RICH_MESSAGE_PHOTO_NO_MEDIA_FOUND')).toBe(true);
    expect(isTelegramRichMediaRejection('Bad Request: RICH_MESSAGE_VIDEO_NO_MEDIA_FOUND')).toBe(true);
    expect(isTelegramRichMediaRejection('Bad Request: RICH_MESSAGE_URL_INVALID')).toBe(false);
    expect(isTelegramRichMediaRejection("Bad Request: can't parse rich message")).toBe(false);
  });

  it('escapes only the HTML metacharacters required for text content', () => {
    expect(escapeTelegramRichHtml(`a < b & c > d "quoted"`)).toBe(`a &lt; b &amp; c &gt; d "quoted"`);
  });
});

describe('degradeTelegramRichBlocks', () => {
  it('writes a details block as a bold heading over its body', () => {
    const source = '<details>\n<summary>算一遍：面值 1000 元</summary>\n\n30 ÷ 1000 = 3%\n\n</details>\n\n后文';
    expect(degradeTelegramRichBlocks(source)).toBe('**算一遍：面值 1000 元**\n\n30 ÷ 1000 = 3%\n\n后文');
  });

  it('unfolds nested details from the inside out and keeps open ones too', () => {
    const source =
      '<details open><summary>外层</summary>\n\n正文\n\n<details><summary>内层</summary>\n\n细节\n\n</details>\n\n</details>';
    expect(degradeTelegramRichBlocks(source)).toBe('**外层**\n\n正文\n\n**内层**\n\n细节');
  });

  it('writes an expandable quotation as an ordinary quotation with its credit', () => {
    const source = '<blockquote expandable>第一行<br>第二行 &amp; 三<cite>《经济学人》</cite></blockquote>';
    expect(degradeTelegramRichBlocks(source)).toBe('> 第一行\n> 第二行 & 三\n> — 《经济学人》');
  });

  it('leaves code samples and text without these blocks untouched', () => {
    const code = 'Use `<details>x</details>` and\n```html\n<details><summary>s</summary>b</details>\n```';
    expect(degradeTelegramRichBlocks(code)).toBe(code);
    expect(degradeTelegramRichBlocks('plain **text**')).toBe('plain **text**');
  });

  it('feeds the escaped HTML retry the unfolded text', () => {
    const compiled = compileTelegramRichMarkdown('<details><summary>S</summary>\n\nBody\n\n</details>');
    expect(compiled.markdown).toContain('<details>');
    expect(compiled.fallbackHtml).toBe('**S**\n\nBody');
  });
});

describe('compactTelegramTables', () => {
  it('rewrites a pipe table with alignment and inline formatting', () => {
    const source = '| 项目 | 数值 |\n|:--|--:|\n| **价格** | $x^2$ |\n| `a` | 3 & 4 |';
    expect(compactTelegramTables(source)).toBe(
      [
        '<table compact>',
        '<tr><th align="left">项目</th><th align="right">数值</th></tr>',
        '<tr><td align="left"><b>价格</b></td><td align="right"><tg-math>x^2</tg-math></td></tr>',
        '<tr><td align="left"><code>a</code></td><td align="right">3 &amp; 4</td></tr>',
        '</table>',
      ].join('\n'),
    );
  });

  it('keeps a table as Markdown when a cell uses something it cannot translate', () => {
    const source = '| a | b |\n|---|---|\n| [link](https://example.com) | 2 |';
    expect(compactTelegramTables(source)).toBe(source);
  });

  it('does not touch tables inside code fences', () => {
    const source = '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```';
    expect(compactTelegramTables(source)).toBe(source);
  });
});
