import { describe, expect, it } from 'vitest';

import type { EudicWord } from '../eudic/types.js';
import type { WordbankPhrase } from './wordbank.js';

import { sampleWordDaily, type WordPool } from './sample.js';

function phrase(expression: string, createdAt: string, extra: Partial<WordbankPhrase> = {}): WordbankPhrase {
  return {
    id: expression,
    createdAt,
    expression,
    requestedExpression: expression,
    language: 'en',
    topic: 'test',
    source: { title: 'Test Source', location: '', url: '', date: '' },
    quote: `A quote using ${expression}.`,
    meaning: '中文',
    explanation: `Explains ${expression}.`,
    simpleRewrite: '',
    tags: [],
    ...extra,
  };
}

function eudic(word: string, extra: Partial<EudicWord> = {}): EudicWord {
  return { word, phon: 'ˈtest', exp: `def of ${word}`, context: '', star: 0, addTime: '', ...extra };
}

describe('sampleWordDaily', () => {
  it('puts AI 词组 first, fills the rest from 欧路', () => {
    const pool: WordPool = {
      phrases: [phrase('alpha', '2026-06-02'), phrase('beta', '2026-06-01')],
      eudic: [eudic('gamma'), eudic('delta'), eudic('epsilon')],
    };
    const items = sampleWordDaily(pool, { count: 4, seed: 'd' });
    expect(items).toHaveLength(4);
    expect(items.slice(0, 2).map((i) => i.source)).toEqual(['ai', 'ai']);
    expect(items.slice(2).every((i) => i.source === 'eudic')).toBe(true);
    expect(items[0].headword).toBe('alpha');
  });

  it('caps total at count', () => {
    const pool: WordPool = {
      phrases: [phrase('a', '2026-06-01')],
      eudic: Array.from({ length: 50 }, (_, i) => eudic(`w${i}`)),
    };
    expect(sampleWordDaily(pool, { count: 10, seed: 'd' })).toHaveLength(10);
  });

  it('honors aiMax so a large AI pool still leaves room for 欧路', () => {
    const pool: WordPool = {
      phrases: Array.from({ length: 8 }, (_, i) => phrase(`ai${i}`, `2026-06-${10 + i}`)),
      eudic: [eudic('e1'), eudic('e2'), eudic('e3')],
    };
    const items = sampleWordDaily(pool, { count: 6, aiMax: 3, seed: 'd' });
    expect(items.filter((i) => i.source === 'ai')).toHaveLength(3);
    expect(items.filter((i) => i.source === 'eudic')).toHaveLength(3);
  });

  it('ranks never-pushed before previously-pushed', () => {
    const pool: WordPool = {
      phrases: [phrase('old', '2026-06-10'), phrase('fresh', '2026-06-01')],
      eudic: [],
    };
    const lastPushedAt = new Map([['old', '2026-06-26T00:00:00Z']]);
    const items = sampleWordDaily(pool, { count: 2, lastPushedAt, seed: 'd' });
    expect(items[0].headword).toBe('fresh');
  });

  it('dedups a 欧路 word that is also an AI phrase', () => {
    const pool: WordPool = {
      phrases: [phrase('Spillover', '2026-06-01')],
      eudic: [eudic('spillover'), eudic('other')],
    };
    const items = sampleWordDaily(pool, { count: 5, seed: 'd' });
    const keys = items.map((i) => i.key);
    expect(keys.filter((k) => k === 'spillover')).toHaveLength(1);
    expect(items.find((i) => i.key === 'spillover')!.source).toBe('ai');
  });

  it('is deterministic for the same seed and varies across seeds', () => {
    const pool: WordPool = {
      phrases: [],
      eudic: Array.from({ length: 40 }, (_, i) => eudic(`w${i}`)),
    };
    const a1 = sampleWordDaily(pool, { count: 10, seed: '2026-06-27' }).map((i) => i.key);
    const a2 = sampleWordDaily(pool, { count: 10, seed: '2026-06-27' }).map((i) => i.key);
    const b = sampleWordDaily(pool, { count: 10, seed: '2026-06-28' }).map((i) => i.key);
    expect(a1).toEqual(a2);
    expect(a1).not.toEqual(b);
  });

  it('drops 欧路 entries with neither definition nor context', () => {
    const pool: WordPool = {
      phrases: [],
      eudic: [eudic('good'), eudic('empty', { exp: '', context: '' })],
    };
    const items = sampleWordDaily(pool, { count: 5, seed: 'd' });
    expect(items.map((i) => i.headword)).toEqual(['good']);
  });
});
