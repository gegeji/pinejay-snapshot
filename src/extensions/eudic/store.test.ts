import { existsSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CSV_PATH = '/tmp/nanoclaw-eudic-store.test.csv';

vi.mock('./dict-index.js', () => ({ lookupHeadword: () => null }));

import { closeDb, getDb, initDb } from '../../shared/db/connection.js';
import { getAuditEvents } from '../../shared/db/audit-events.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { eudicHost } from './host-context.js';
import { importNewestEudicExport, readAllEudicWords, readEudicSnapshot } from './store.js';

eudicHost.set({ exportCsv: CSV_PATH, exportDir: () => '', eslIndexDb: '', home: () => '' });

function csv(...words: string[]): string {
  return [
    '#,单词,音标,解释,笔记',
    ...words.map((word, index) => `${index + 1},${word},/${word[0]}/,"a definition for ${word}",note ${index + 1}`),
  ].join('\n');
}

beforeEach(() => {
  initDb(':memory:');
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
  rmSync(CSV_PATH, { force: true });
});

describe('Eudic SQLite snapshot store', () => {
  it('imports normalized rows, verifies them, audits the operation, and removes the transport', () => {
    writeFileSync(CSV_PATH, csv('alpha', 'alpha', 'bravo'));

    expect(importNewestEudicExport()).toEqual({ imported: true, count: 3, sourceRemoved: true });
    expect(existsSync(CSV_PATH)).toBe(false);
    expect(readAllEudicWords().map((word) => word.word)).toEqual(['alpha', 'alpha', 'bravo']);

    const audit = getAuditEvents({ limit: 20 });
    expect(audit.some((event) => event.action === 'wordbank.eudic.import' && event.status === 'succeeded')).toBe(true);
    expect(
      audit.some((event) => event.action === 'wordbank.eudic.source_cleanup' && event.status === 'succeeded'),
    ).toBe(true);
  });

  it('is idempotent for the active snapshot and supports A to B to A replacement', () => {
    const a = csv('alpha', 'bravo');
    writeFileSync(CSV_PATH, a);
    importNewestEudicExport();

    writeFileSync(CSV_PATH, a);
    expect(importNewestEudicExport().imported).toBe(false);

    writeFileSync(CSV_PATH, csv('charlie'));
    importNewestEudicExport();
    expect(readAllEudicWords().map((word) => word.word)).toEqual(['charlie']);

    writeFileSync(CSV_PATH, a);
    expect(importNewestEudicExport().imported).toBe(true);
    expect(readAllEudicWords().map((word) => word.word)).toEqual(['alpha', 'bravo']);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM eudic_imports').get()).toEqual({ n: 1 });
  });

  it('keeps the previous snapshot and source CSV when a replacement is invalid', () => {
    writeFileSync(CSV_PATH, csv('alpha'));
    importNewestEudicExport();

    writeFileSync(CSV_PATH, 'word,meaning\ncorrupt,row');
    expect(() => importNewestEudicExport()).toThrow('missing 单词');
    expect(existsSync(CSV_PATH)).toBe(true);
    expect(readAllEudicWords().map((word) => word.word)).toEqual(['alpha']);
  });

  it('paginates newest order and produces disjoint exhaustive shuffle batches', () => {
    writeFileSync(CSV_PATH, csv('alpha', 'bravo', 'charlie', 'delta', 'echo'));
    importNewestEudicExport();

    expect(readEudicSnapshot(2, { offset: 2 }).words.map((word) => word.word)).toEqual(['charlie', 'delta']);
    const batches = [0, 1, 2].flatMap((batch) =>
      readEudicSnapshot(2, { shuffle: true, batch }).words.map((word) => word.word),
    );
    expect(batches).toHaveLength(5);
    expect([...new Set(batches)].sort()).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  });
});
