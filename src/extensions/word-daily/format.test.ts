import { describe, expect, it } from 'vitest';

import { formatWordDaily, type FormattedItem } from './format.js';

function item(over: Partial<FormattedItem>): FormattedItem {
  return {
    source: 'eudic',
    key: 'k',
    headword: 'word',
    ipa: '',
    explanation: 'a definition',
    simpleRewrite: '',
    context: '',
    contextSource: '',
    example: '',
    exampleSource: '',
    ...over,
  };
}

describe('formatWordDaily', () => {
  it('returns [] for no items', () => {
    expect(formatWordDaily([], { date: '2026-06-27' })).toEqual([]);
  });

  it('renders a header and a numbered, bolded item with IPA, definition, example', () => {
    const [msg] = formatWordDaily(
      [
        item({
          headword: 'resit',
          ipa: 'ˌriːˈsɪt',
          explanation: 'take an exam again',
          example: 'He failed the resit.',
          exampleSource: 'Tatoeba',
        }),
      ],
      { date: '2026-06-27' },
    );
    expect(msg).toContain('**📚 每日词组，2026-06-27**');
    expect(msg).toContain('1. **resit** /ˌriːˈsɪt/');
    expect(msg).toContain('take an exam again');
    expect(msg).toContain('"He failed the resit." — Tatoeba');
  });

  it('strips wrapping slashes from IPA (no double slash) and drops non-IPA junk', () => {
    const [withSlashes] = formatWordDaily([item({ headword: 'misdeeds', ipa: '/ˌmɪsˈdiːd/' })], { date: 'd' });
    expect(withSlashes).toContain('**misdeeds** /ˌmɪsˈdiːd/');
    expect(withSlashes).not.toContain('//');
    const [junk] = formatWordDaily([item({ headword: 'filter out', ipa: 'light' })], { date: 'd' });
    expect(junk).toContain('**filter out**');
    expect(junk).not.toContain('light');
  });

  it('shows the AI ≈ simple rewrite line', () => {
    const [msg] = formatWordDaily(
      [item({ source: 'ai', headword: 'a pair of binoculars', simpleRewrite: 'one set of binoculars' })],
      { date: 'd' },
    );
    expect(msg).toContain('**a pair of binoculars** ≈ one set of binoculars');
  });

  it('separates the plain-English rewrite, explanation, and example into paragraphs', () => {
    const [msg] = formatWordDaily(
      [
        item({
          source: 'ai',
          headword: 'look askance at',
          simpleRewrite: 'disapprove of',
          explanation: 'To look askance at something is to view it with suspicion, disapproval, or scepticism.',
          example: 'The party looks askance at Han chauvinism.',
          exampleSource: 'Why criticism of the Qing dynasty scares the Communist Party',
        }),
      ],
      { date: '2026-07-31' },
    );

    expect(msg).toContain(
      '1. **look askance at** ≈ disapprove of\n\n' +
        '   To look askance at something is to view it with suspicion, disapproval, or scepticism.\n\n' +
        '   "The party looks askance at Han chauvinism." — Why criticism of the Qing dynasty scares the Communist Party',
    );
    expect(msg).not.toContain('disapprove of\n   To look askance at');
  });

  it('neutralizes stray markdown control chars in content so bold stays balanced', () => {
    const [msg] = formatWordDaily([item({ headword: 'a_b', explanation: 'has * and _ and ` and [brackets]' })], {
      date: 'd',
    });
    expect((msg.match(/\*/g) ?? []).length % 2).toBe(0);
    expect(msg).not.toContain('`');
    expect(msg).not.toContain('[brackets]');
  });

  it('splits into multiple messages when the body exceeds the cap', () => {
    const big = 'x'.repeat(400);
    const many = Array.from({ length: 20 }, (_, i) => item({ headword: `w${i}`, explanation: big }));
    const messages = formatWordDaily(many, { date: 'd' });
    expect(messages.length).toBeGreaterThan(1);
    messages.forEach((m) => expect(m.length).toBeLessThanOrEqual(3500));
  });
});
