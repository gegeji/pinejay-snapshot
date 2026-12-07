import { rmSync, writeFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

const CSV_PATH = '/tmp/nanoclaw-eudic-export.test.csv';

vi.mock('./dict-index.js', () => ({ lookupHeadword: () => null }));

import {
  parseCsv,
  parseEudicCsvWords,
  extractEnglishGloss,
  readEudicCsvExport,
  __resetCsvCacheForTest,
} from './csv-export.js';
import { eudicHost } from './host-context.js';

eudicHost.set({ exportCsv: CSV_PATH, exportDir: () => '', eslIndexDb: '', home: () => '' });

afterEach(() => {
  __resetCsvCacheForTest();
  rmSync(CSV_PATH, { force: true });
});

describe('parseCsv', () => {
  it('handles quoted fields with embedded commas and newlines', () => {
    const rows = parseCsv('a,b,c\r\n1,"x, y","line1\r\nline2"\r\n2,"q","r"');
    expect(rows[0]).toEqual(['a', 'b', 'c']);
    expect(rows[1]).toEqual(['1', 'x, y', 'line1\nline2']);
    expect(rows[2]).toEqual(['2', 'q', 'r']);
  });

  it('strips a leading BOM from the first cell', () => {
    expect(parseCsv('﻿#,单词\n1,resit')[0]).toEqual(['#', '单词']);
  });
});

describe('parseEudicCsvWords', () => {
  it('maps fields by header name when columns are reordered', () => {
    const words = parseEudicCsvWords('笔记,解释,单词,音标\ncontext,"a useful definition",alpha,/a/');
    expect(words[0]).toMatchObject({ word: 'alpha', phon: '/a/', exp: 'a useful definition', context: 'context' });
  });

  it('rejects a file without required named columns', () => {
    expect(() => parseEudicCsvWords('word,meaning\nalpha,test')).toThrow('missing 单词');
  });
});

describe('extractEnglishGloss', () => {
  const blob = [
    're·sit ',
    'noun',
    '/ˈriːsɪt/',
    '(British English英式英語) ',
    'the act of taking an exam or a test again, usually after failing it the first time重考；補考',
    '- ',
    'Students are only allowed one resit.學生只有一次補考機會。',
  ].join('\r\n');

  it('returns the first English definition with the Chinese stripped', () => {
    expect(extractEnglishGloss('resits', blob)).toBe(
      'the act of taking an exam or a test again, usually after failing it the first time',
    );
  });

  it('skips register labels / inflection lines', () => {
    expect(
      extractEnglishGloss('stiffer', 'stiff\nadjective\ninformal\nstiffer, superlative\nnot easy to bend硬的'),
    ).toBe('not easy to bend');
  });
});

describe('readEudicCsvExport', () => {
  it('reads newest-first words with extracted English glosses', () => {
    const csv =
      '#,单词,音标,解释,笔记\r\n' +
      '1,"resit","/ˈriːsɪt/","re·sit\r\nnoun\r\n/ˈriːsɪt/\r\nthe act of taking an exam again重考",""\r\n' +
      '2,"emerge","","e·merge\r\nverb\r\nto come out of something重新出现",""';
    writeFileSync(CSV_PATH, csv, 'utf8');

    const res = readEudicCsvExport(150);
    expect(res.available).toBe(true);
    expect(res.total).toBe(2);
    expect(res.words[0].word).toBe('resit');
    expect(res.words[0].exp).toBe('the act of taking an exam again');
    expect(res.words[0].phon).toBe('/ˈriːsɪt/');
    expect(res.words[1].word).toBe('emerge');
  });

  it('reports unavailable when the file is missing', () => {
    expect(readEudicCsvExport().available).toBe(false);
  });
});

describe('readEudicCsvExport shuffle rotation', () => {
  const FIVE =
    '#,单词,音标,解释,笔记\r\n' +
    ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((w, i) => `${i + 1},"${w}","","${w} def",""`).join('\r\n');
  const words = (r: ReturnType<typeof readEudicCsvExport>) => r.words.map((w) => w.word);

  it('newest mode (default) keeps the CSV order, no batch info', () => {
    writeFileSync(CSV_PATH, FIVE, 'utf8');
    const res = readEudicCsvExport(2);
    expect(res.mode).toBe('newest');
    expect(res.batch).toBeUndefined();
    expect(words(res)).toEqual(['alpha', 'bravo']);
  });

  it('pages newest mode with an offset without changing shuffle semantics', () => {
    writeFileSync(CSV_PATH, FIVE, 'utf8');
    expect(words(readEudicCsvExport(2, { offset: 2 }))).toEqual(['charlie', 'delta']);
    expect(words(readEudicCsvExport(2, { offset: 4 }))).toEqual(['echo']);
  });

  it('shuffle mode walks non-overlapping batches that cover every word once', () => {
    writeFileSync(CSV_PATH, FIVE, 'utf8');
    const b0 = readEudicCsvExport(2, { shuffle: true, batch: 0, seed: 'fixed' });
    const b1 = readEudicCsvExport(2, { shuffle: true, batch: 1, seed: 'fixed' });
    const b2 = readEudicCsvExport(2, { shuffle: true, batch: 2, seed: 'fixed' });

    expect(b0.mode).toBe('shuffle');
    expect(b0.batch).toEqual({ index: 0, count: 3 });
    expect(b2.batch).toEqual({ index: 2, count: 3 });
    expect(b0.words.length).toBe(2);
    expect(b2.words.length).toBe(1);

    const union = [...words(b0), ...words(b1), ...words(b2)].sort();
    expect(union).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);
    expect(words(b0)).not.toEqual(['alpha', 'bravo']);
  });

  it('is deterministic for a given seed and wraps batch modulo the count', () => {
    writeFileSync(CSV_PATH, FIVE, 'utf8');
    const a = readEudicCsvExport(2, { shuffle: true, batch: 0, seed: 'fixed' });
    const aAgain = readEudicCsvExport(2, { shuffle: true, batch: 0, seed: 'fixed' });
    expect(words(aAgain)).toEqual(words(a));

    const wrapped = readEudicCsvExport(2, { shuffle: true, batch: 3, seed: 'fixed' });
    expect(wrapped.batch).toEqual({ index: 0, count: 3 });
    expect(words(wrapped)).toEqual(words(a));
  });
});
