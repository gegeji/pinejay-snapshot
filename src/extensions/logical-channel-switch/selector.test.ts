import { describe, it, expect } from 'vitest';
import { MAX_SUGGESTIONS, resolveChannelSelector, suggestChannels, type SelectableChannel } from './selector.js';

function channels(...names: string[]): SelectableChannel[] {
  return names.map((name, i) => ({ index: i + 1, name, id: `lc-${i + 1}` }));
}

function matchedName(raw: string, list: SelectableChannel[]): string | undefined {
  const result = resolveChannelSelector(raw, list);
  return result.kind === 'match' ? result.channel.name : undefined;
}

describe('resolveChannelSelector', () => {
  const real = channels('(测试)Are you Gemini', 'QA Book: AI Empires', 'web qa 3', '每日词组', '经济学人 · 5/16');

  it.each(['(测试)Are you Gemini', 'QA Book: AI Empires', 'web qa 3', '每日词组', '经济学人 · 5/16'])(
    'matches the exact name %s',
    (name) => {
      expect(matchedName(name, real)).toBe(name);
    },
  );

  it('trims surrounding whitespace before matching', () => {
    expect(matchedName('  web qa 3  ', real)).toBe('web qa 3');
  });

  it('falls back to case-insensitive matching with collapsed whitespace', () => {
    expect(matchedName('WEB   QA 3', real)).toBe('web qa 3');
    expect(matchedName('qa book:  ai empires', real)).toBe('QA Book: AI Empires');
  });

  it('folds full-width characters and ideographic spaces with NFKC', () => {
    expect(matchedName('ｗｅｂ　ｑａ　３', real)).toBe('web qa 3');
    expect(matchedName('（测试）Are you Gemini', real)).toBe('(测试)Are you Gemini');
    expect(matchedName('QA Book：AI Empires', real)).toBe('QA Book: AI Empires');
  });

  it('accepts middle-dot variants and missing spaces around punctuation', () => {
    expect(matchedName('经济学人・5/16', real)).toBe('经济学人 · 5/16');
    expect(matchedName('经济学人·5/16', real)).toBe('经济学人 · 5/16');
    expect(matchedName('webqa3', real)).toBe('web qa 3');
  });

  it('prefers an exact match over a looser one', () => {
    const list = channels('Work', 'work');
    expect(resolveChannelSelector('work', list)).toMatchObject({ kind: 'match', channel: { id: 'lc-2' } });
    expect(resolveChannelSelector('WORK', list)).toMatchObject({ kind: 'ambiguous' });
  });

  it('returns every channel that shares the matched name as ambiguous', () => {
    const list = channels('TE-20990101', 'TE-20990101', 'other');
    const result = resolveChannelSelector('te-20990101', list);
    expect(result.kind).toBe('ambiguous');
    if (result.kind !== 'ambiguous') throw new Error('expected ambiguous');
    expect(result.candidates.map((c) => c.index)).toEqual([1, 2]);
  });

  it('selects by list number', () => {
    expect(matchedName('3', real)).toBe('web qa 3');
    expect(matchedName('３', real)).toBe('web qa 3');
    expect(matchedName('#4', real)).toBe('每日词组');
  });

  it('reports numbers outside the list', () => {
    expect(resolveChannelSelector('0', real)).toEqual({ kind: 'index_out_of_range', index: 0, total: 5 });
    expect(resolveChannelSelector('#99', real)).toEqual({ kind: 'index_out_of_range', index: 99, total: 5 });
  });

  it('lets a channel literally named like a number win over the list number, with #n as the escape', () => {
    const list = channels('12', 'alpha', '3b1b');
    expect(matchedName('12', list)).toBe('12');
    expect(matchedName('2', list)).toBe('alpha');
    expect(matchedName('3b1b', list)).toBe('3b1b');
    expect(resolveChannelSelector('#12', list)).toEqual({ kind: 'index_out_of_range', index: 12, total: 3 });
    expect(matchedName('#1', list)).toBe('12');
  });

  it('suggests close names when nothing matches', () => {
    const result = resolveChannelSelector('web qa 4', real);
    expect(result.kind).toBe('not_found');
    if (result.kind !== 'not_found') throw new Error('expected not_found');
    expect(result.suggestions.map((c) => c.name)).toEqual(['web qa 3']);
  });
});

describe('suggestChannels', () => {
  it('puts substring hits before edit-distance hits and caps the list', () => {
    const many = channels(...Array.from({ length: 12 }, (_, i) => `daily note ${i + 1}`), 'dialy');
    const result = suggestChannels('daily', many);
    expect(result).toHaveLength(MAX_SUGGESTIONS);
    expect(result.every((c) => c.name.startsWith('daily note'))).toBe(true);
  });

  it('includes typo matches by edit distance', () => {
    expect(suggestChannels('each daay', channels('each day', 'unrelated')).map((c) => c.name)).toEqual(['each day']);
  });

  it('gives one-character input substring hits only, not every short name', () => {
    const list = channels('a', 'b', 'cd', 'xyz', 'ab');
    expect(suggestChannels('z', list).map((c) => c.name)).toEqual(['xyz']);
    expect(suggestChannels('q', list)).toEqual([]);
  });

  it('skips suggestions for very long input', () => {
    expect(suggestChannels('web qa 3 '.repeat(20), channels('web qa 3'))).toEqual([]);
  });

  it('returns nothing for unrelated text', () => {
    expect(suggestChannels('zzzzzz', channels('web qa 3', '每日词组'))).toEqual([]);
  });

  it('matches Chinese substrings', () => {
    expect(
      suggestChannels('经济学人', channels('经济学人 · 5/16', '经济学人 · 5/23', '每日词组')).map((c) => c.index),
    ).toEqual([1, 2]);
  });
});
