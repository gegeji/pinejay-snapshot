import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../eudic/store.js', () => ({
  readEudicSnapshot: vi.fn(() => ({
    available: false,
    total: 0,
    words: [],
    importedAt: '',
    fingerprint: '',
    mode: 'newest',
  })),
}));

import { readEudicSnapshot } from '../eudic/store.js';
import { queryWordbank } from './wordbank.js';

let dir: string;
const wordbankRoot = (): string => join(dir, 'language', 'wordbank');
const prevEnv = process.env.MYKNOWLEDGEBASE_PATH;

function seedWordbank(recent: unknown, index?: unknown): void {
  const wb = join(dir, 'language', 'wordbank');
  mkdirSync(wb, { recursive: true });
  writeFileSync(join(wb, 'recent.json'), JSON.stringify(recent), 'utf8');
  if (index !== undefined) writeFileSync(join(wb, 'index.json'), JSON.stringify(index), 'utf8');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-test-'));
  process.env.MYKNOWLEDGEBASE_PATH = dir;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env.MYKNOWLEDGEBASE_PATH = prevEnv;
  vi.restoreAllMocks();
});

describe('queryWordbank', () => {
  it('pages the complete phrase JSONL archive instead of truncating recent.json', async () => {
    const wb = join(dir, 'language', 'wordbank');
    mkdirSync(wb, { recursive: true });
    const lines = Array.from({ length: 105 }, (_, i) =>
      JSON.stringify({ id: `p${i}`, created_at: '2026-06-14T02:00:00Z', expression: `phrase ${i}` }),
    );
    writeFileSync(join(wb, 'entries.jsonl'), lines.join('\n'), 'utf8');
    writeFileSync(join(wb, 'index.json'), JSON.stringify({ total_entries: 105 }), 'utf8');
    const first = await queryWordbank(wordbankRoot(), { limit: 100 });
    const last = await queryWordbank(wordbankRoot(), { phraseOffset: first.phrases.nextOffset!, limit: 100 });
    expect(first.phrases.nextOffset).toBe(100);
    expect(last.phrases.entries).toHaveLength(5);
    expect(last.phrases.nextOffset).toBeNull();
  });

  it('maps Word Skill snake_case entries to camelCase phrases', async () => {
    seedWordbank(
      [
        {
          id: 'p1',
          created_at: '2026-06-14T02:00:00Z',
          expression: 'curb inflation',
          requested_expression: 'curb inflation',
          language: 'en',
          topic: 'economics/monetary',
          source: { title: 'FT', location: '', url: '', date: '2026-06-13' },
          quote: 'The central bank moved to curb inflation.',
          meaning: '抑制通胀',
          explanation: 'curb = 勒住、抑制。',
          simple_rewrite: 'bring inflation down',
          tags: ['verb+noun'],
        },
      ],
      { total_entries: 7, topics: [{ slug: 'economics-monetary', topic: 'economics/monetary', count: 3 }] },
    );

    const res = await queryWordbank(wordbankRoot());

    expect(res.phrases.entries).toHaveLength(1);
    const p = res.phrases.entries[0];
    expect(p.expression).toBe('curb inflation');
    expect(p.explanation).toBe('curb = 勒住、抑制。');
    expect(p.simpleRewrite).toBe('bring inflation down');
    expect(res.phrases.total).toBe(7);
    expect(res.readErrors).toHaveLength(0);
  });

  it('reports none when no database snapshot exists', async () => {
    const res = await queryWordbank(wordbankRoot());
    expect(res.eudic.source).toBe('none');
    expect(res.eudic.available).toBe(false);
  });

  it('reads the active database snapshot', async () => {
    vi.mocked(readEudicSnapshot).mockReturnValueOnce({
      available: true,
      total: 8728,
      words: [{ word: 'resit', phon: '/ˈriːsɪt/', exp: 'to take an exam again', context: '', star: 0, addTime: '' }],
      importedAt: '2026-07-12T00:00:00.000Z',
      fingerprint: 'abcdef0123456789abcdef',
      mode: 'newest',
    });
    const res = await queryWordbank(wordbankRoot());
    expect(res.eudic.source).toBe('database');
    expect(res.eudic.snapshotId).toBe('abcdef0123456789');
    expect(res.eudic.total).toBe(8728);
    expect(res.eudic.words[0].word).toBe('resit');
    expect(res.eudic.words[0].exp).toBe('to take an exam again');
  });

  it('marks a Eudic word organized when any AI phrase holds it, matching on word form', async () => {
    seedWordbank([
      { id: 'p1', created_at: '2026-10-01', expression: 'Tide  over', requested_expression: 'tide over', quote: 'q' },
      { id: 'p2', created_at: '2026-10-02', expression: 'leverage it', requested_expression: 'Leverage', quote: 'q' },
    ]);
    const word = (w: string) => ({ word: w, phon: '', exp: '', context: `ctx ${w}`, star: 0, addTime: '' });
    vi.mocked(readEudicSnapshot).mockReturnValueOnce({
      available: true,
      total: 612,
      words: [word('ephemeral'), word('TIDE OVER'), word('leverage'), word('curtail')],
      importedAt: '2026-10-31T00:00:00.000Z',
      fingerprint: 'abc',
      mode: 'newest',
    });
    const res = await queryWordbank(wordbankRoot(), { eudicOffset: 0, limit: 4 });
    expect(res.eudic.words.map((w) => [w.word, w.organized])).toEqual([
      ['ephemeral', false],
      ['TIDE OVER', true],
      ['leverage', true],
      ['curtail', false],
    ]);
    expect(res.eudic.words[1].context).toBe('ctx TIDE OVER');
    expect(res.eudic.total).toBe(612);
    expect(res.eudic.nextOffset).toBe(4);
  });

  describe('when the word groups cannot be read the state is unknown, not unorganized', () => {
    const snapshot = {
      available: true as const,
      total: 1,
      words: [{ word: 'resit', phon: '', exp: '', context: '', star: 0, addTime: '' }],
      importedAt: '',
      fingerprint: 'abc',
      mode: 'newest' as const,
    };

    it('is null when no wordbank is configured', async () => {
      vi.mocked(readEudicSnapshot).mockReturnValueOnce(snapshot);
      const res = await queryWordbank('');
      expect(res.eudic.words[0].organized).toBeNull();
    });

    it('is null when the wordbank has no phrase file', async () => {
      vi.mocked(readEudicSnapshot).mockReturnValueOnce(snapshot);
      const res = await queryWordbank(wordbankRoot());
      expect(res.eudic.words[0].organized).toBeNull();
    });

    it('is null when the phrase file is corrupt', async () => {
      const wb = wordbankRoot();
      mkdirSync(wb, { recursive: true });
      writeFileSync(join(wb, 'recent.json'), '{not json', 'utf8');
      vi.mocked(readEudicSnapshot).mockReturnValueOnce(snapshot);
      const res = await queryWordbank(wb);
      expect(res.readErrors.length).toBeGreaterThan(0);
      expect(res.eudic.words[0].organized).toBeNull();
    });

    it('is false, not null, when the word groups were read and hold no such word', async () => {
      seedWordbank([{ id: 'p1', created_at: '2026-10-01', expression: 'tide over', quote: 'q' }]);
      vi.mocked(readEudicSnapshot).mockReturnValueOnce(snapshot);
      const res = await queryWordbank(wordbankRoot());
      expect(res.eudic.words[0].organized).toBe(false);
    });
  });

  it('threads shuffle/batch to the snapshot reader and surfaces mode + batch', async () => {
    vi.mocked(readEudicSnapshot).mockReturnValueOnce({
      available: true,
      total: 300,
      words: [{ word: 'rota', phon: '', exp: '', context: '', star: 0, addTime: '' }],
      importedAt: '2026-07-12T00:00:00.000Z',
      fingerprint: 'abc',
      mode: 'shuffle',
      batch: { index: 1, count: 2 },
    });
    const res = await queryWordbank(wordbankRoot(), { shuffle: true, batch: 1 });
    expect(readEudicSnapshot).toHaveBeenCalledWith(24, { shuffle: true, batch: 1, offset: undefined });
    expect(res.eudic.mode).toBe('shuffle');
    expect(res.eudic.batch).toEqual({ index: 1, count: 2 });
  });

  it('treats a missing wordbank as empty without a read error', async () => {
    const res = await queryWordbank(wordbankRoot());
    expect(res.phrases.entries).toHaveLength(0);
    expect(res.phrases.total).toBe(0);
    expect(res.readErrors).toHaveLength(0);
  });

  it('surfaces a corrupt recent.json as a read error', async () => {
    const wb = join(dir, 'language', 'wordbank');
    mkdirSync(wb, { recursive: true });
    writeFileSync(join(wb, 'recent.json'), '{ not valid json', 'utf8');

    const res = await queryWordbank(wordbankRoot());
    expect(res.phrases.entries).toHaveLength(0);
    expect(res.readErrors).toContainEqual(
      expect.objectContaining({
        source: 'wordbank-recent',
        failure: {
          code: 'tools_source_read_failed',
          message: { key: 'productError.toolsSourceReadFailed', params: { source: 'wordbank-recent' } },
        },
      }),
    );
  });
});
