import { describe, expect, it } from 'vitest';

import { extractBlocks, tagText, unwrapCdata } from './feed-xml.js';

describe('extractBlocks / tagText CDATA close-tag awareness (2026-07 entry-drop fix)', () => {
  it('does not truncate an entry at a literal close tag nested inside CDATA', () => {
    const xml = `
      <rss><channel>
        <item>
          <title>How to write RSS</title>
          <description><![CDATA[<p>Close the entry with an </item> tag.</p>]]></description>
          <guid>post-1</guid>
          <link>https://example.com/1</link>
        </item>
        <item>
          <title>Second post</title>
          <description>plain</description>
          <guid>post-2</guid>
          <link>https://example.com/2</link>
        </item>
      </channel></rss>
    `;

    const blocks = extractBlocks(xml, 'item');
    expect(blocks).toHaveLength(2);

    expect(tagText(blocks[0]!, 'guid')).toBe('post-1');
    expect(tagText(blocks[0]!, 'link')).toBe('https://example.com/1');
    expect(tagText(blocks[0]!, 'description')).toContain('Close the entry with an </item> tag.');

    expect(tagText(blocks[1]!, 'guid')).toBe('post-2');
    expect(tagText(blocks[1]!, 'link')).toBe('https://example.com/2');
  });
});

describe('tagText / extractBlocks self-closing-tag awareness (2026-07 markup-as-scalar fix)', () => {
  it('skips a self-closing namespaced sibling and reads the real element', () => {
    const item = `
      <item>
        <atom:link rel="replies" type="text/html" href="http://x/c"/>
        <link>https://real.example/a</link>
      </item>
    `;

    expect(tagText(item, 'link')).toBe('https://real.example/a');
  });

  it('does not let a self-closing item swallow the following real entry', () => {
    const xml = `<item/><item><title>Real</title><link>https://real.example/b</link></item>`;

    const blocks = extractBlocks(xml, 'item');
    expect(blocks).toHaveLength(1);
    expect(tagText(blocks[0]!, 'link')).toBe('https://real.example/b');
  });
});

describe('extractBlocks ReDoS resistance (2026-07 unbalanced-tag regression)', () => {
  it('returns quickly instead of backtracking exponentially when many CDATA sections precede an unclosed tag', () => {
    let xml = '<item>';
    for (let i = 0; i < 40; i++) {
      xml += '<![CDATA[x]]>';
    }

    const start = Date.now();
    const blocks = extractBlocks(xml, 'item');
    const elapsed = Date.now() - start;

    expect(blocks).toHaveLength(0);
    expect(elapsed).toBeLessThan(1000);
  });
});

describe('unwrapCdata mixed/multi-section handling', () => {
  it('unwraps a value that is entirely one CDATA section (unchanged behavior)', () => {
    expect(unwrapCdata('<![CDATA[hello]]>')).toBe('hello');
  });

  it('strips CDATA markers from mixed plain-text-plus-CDATA content', () => {
    expect(unwrapCdata('<![CDATA[hello]]> and more')).toBe('hello and more');
  });

  it('strips markers from a value carrying more than one CDATA section', () => {
    expect(unwrapCdata('<![CDATA[a]]>mid<![CDATA[b]]>')).toBe('amidb');
  });

  it('returns non-CDATA values unchanged', () => {
    expect(unwrapCdata('plain text')).toBe('plain text');
  });
});
