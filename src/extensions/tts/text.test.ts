import { describe, expect, it } from 'vitest';

import { cleanTextForSpeech, detectLanguage, extractTextForTts, segmentTextByBytes, utf8Bytes } from './text.js';

describe('TTS text extraction', () => {
  it('extracts normal chat text and strips common markdown noise', () => {
    expect(cleanTextForSpeech('## Title\n\n[Read this](https://example.com)\n\n```ts\nconst x = 1;\n```\n`done`')).toBe(
      'Title Read this code omitted done',
    );
  });

  it('skips cards, edits, and non-chat messages', () => {
    expect(extractTextForTts('system', { text: 'hello' })).toBeNull();
    expect(extractTextForTts('chat', { operation: 'edit', text: 'hello' })).toBeNull();
    expect(extractTextForTts('chat', { type: 'ask_question', text: 'hello' })).toBeNull();
  });

  it('returns the full cleaned reply without truncating', () => {
    expect(extractTextForTts('chat', { text: 'abcdef' })).toBe('abcdef');
  });

  it('cleans scraped-article noise: dropcap, nav separators, scaffolding lines', () => {
    const scraped = [
      '# Content',
      'Unknown',
      '|',
      'Next',
      '|',
      'Section menu',
      '|',
      'W',
      'hat does the good life look like?',
      '■',
      'Main menu',
    ].join('\n');
    expect(cleanTextForSpeech(scraped)).toBe('What does the good life look like?');
  });
});

describe('leftover control markup', () => {
  it('is dropped rather than read aloud', () => {
    expect(cleanTextForSpeech('<|emotion:amusement|>**Ha!** <|sfx:laughter|>')).toBe('Ha!');
  });
});

describe('detectLanguage', () => {
  it('picks Japanese when kana appear among the kanji', () => {
    expect(detectLanguage('今日は天気がいいですね。')).toBe('ja');
    expect(detectLanguage('東京大学に行きます')).toBe('ja');
  });

  it('picks Chinese for Han text without kana', () => {
    expect(detectLanguage('今天天气很好，我们去公园散步吧。')).toBe('zh');
    expect(detectLanguage('跟我读：今天是星期一 Monday')).toBe('zh');
  });

  it('falls back to English for Latin text, mostly-Latin text and text without letters', () => {
    expect(detectLanguage("J'étudie le français.")).toBe('en');
    expect(detectLanguage('The word for cat is 猫 in Chinese and Japanese.')).toBe('en');
    expect(detectLanguage('123 456')).toBe('en');
  });
});

describe('segmentTextByBytes', () => {
  it('keeps text under the limit as one segment', () => {
    expect(segmentTextByBytes('hello world', 100)).toEqual(['hello world']);
  });

  it('bounds every segment in UTF-8 bytes, so CJK splits sooner than ASCII', () => {
    const chinese = '第一句话。第二句话！第三句话？第四句话。';
    const segments = segmentTextByBytes(chinese, 18);
    expect(segments).toEqual(['第一句话。', '第二句话！', '第三句话？', '第四句话。']);
    for (const segment of segments) expect(utf8Bytes(segment)).toBeLessThanOrEqual(18);
    expect(segmentTextByBytes('abcde fghij klmno', 18)).toHaveLength(1);
  });

  it('splits English at word boundaries without losing words', () => {
    const text = 'one two three four five six seven eight nine ten';
    const segments = segmentTextByBytes(text, 12);
    for (const segment of segments) expect(utf8Bytes(segment)).toBeLessThanOrEqual(12);
    expect(segments.join(' ').split(/\s+/)).toEqual(text.split(' '));
  });

  it('prefers a sentence boundary over a later word boundary', () => {
    const segments = segmentTextByBytes('First clause is here. and then some more words here please', 30);
    expect(segments[0]).toBe('First clause is here.');
  });

  it('hard-splits an unbroken run without breaking a surrogate pair', () => {
    const text = '😀'.repeat(10);
    const segments = segmentTextByBytes(text, 10);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.join('')).toBe(text);
    for (const segment of segments) expect(utf8Bytes(segment)).toBeLessThanOrEqual(10);
  });

  it('returns nothing for empty input', () => {
    expect(segmentTextByBytes('   ', 10)).toEqual([]);
  });
});
