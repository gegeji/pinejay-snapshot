import { rmSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DB_PATH = '/tmp/nanoclaw-dict-index.test.sqlite';

import { lookupHeadword, dictIndexAvailable, __resetDictIndexForTest } from './dict-index.js';
import { eudicHost } from './host-context.js';

eudicHost.set({ exportCsv: '', exportDir: () => '', eslIndexDb: DB_PATH, home: () => '' });

beforeAll(() => {
  rmSync(DB_PATH, { force: true });
  const db = new Database(DB_PATH);
  db.exec(
    `CREATE TABLE entries (headword TEXT NOT NULL, sense_idx INTEGER NOT NULL, subtitle TEXT NOT NULL, ipa_uk TEXT NOT NULL);`,
  );
  const ins = db.prepare('INSERT INTO entries (headword, sense_idx, subtitle, ipa_uk) VALUES (?, ?, ?, ?)');
  ins.run('resit', 0, 'the act of taking an exam again', '/ˈriːsɪt/');
  ins.run('resit', 1, 'a second sense', '/ˈriːsɪt/');
  ins.run('resits', 0, 'the act of taking an exam again', '/ˈriːsɪt/');
  db.close();
  __resetDictIndexForTest();
});

afterAll(() => {
  __resetDictIndexForTest();
  rmSync(DB_PATH, { force: true });
});

describe('dict-index', () => {
  it('is available when the DB exists', () => {
    expect(dictIndexAvailable()).toBe(true);
  });

  it('returns the sense_idx 0 subtitle + IPA', () => {
    expect(lookupHeadword('resit')).toEqual({ def: 'the act of taking an exam again', ipa: '/ˈriːsɪt/' });
  });

  it('resolves an inflected form and is case-insensitive', () => {
    expect(lookupHeadword('RESITS')?.def).toBe('the act of taking an exam again');
  });

  it('returns null for an unknown headword', () => {
    expect(lookupHeadword('trilemma')).toBeNull();
  });
});
