import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getWritableDb } from '../db/connection.js';
import { draftContentSha256 } from '../db/draft-versions.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from '../db/test-support.js';
import { commitDraftVersion, setDraftSkip } from '../db/writes-drafts.js';
import { DraftLibraryReader, draftItems } from './library.js';
import type { MergedArticle } from './purewriter-sync.js';

const article = (over: Partial<MergedArticle> = {}): MergedArticle => ({
  id: 'a1',
  title: '',
  content: '第一段。\n\n第二段。',
  folderId: 'book',
  updateTime: 100,
  titleUpdateTime: 0,
  folderIdUpdateTime: 0,
  createTime: 50,
  variants: null,
  ...over,
});

let dir: string;
beforeEach(() => {
  dir = setupChronicleTestDb('draft-library-').testDir;
});
afterEach(() => teardownChronicleTestDb(dir));

describe('draftItems', () => {
  it('lists a new article and leaves out a blank one', () => {
    const items = draftItems(getWritableDb(), [article(), article({ id: 'blank', content: '  \n' })]);
    expect(items.map((i) => [i.articleId, i.status])).toEqual([['a1', 'new']]);
    expect(items[0]).toMatchObject({ firstLine: '第一段。', ending: '第一段。\n\n第二段。' });
  });

  it('drops an article once Chronicle holds that text, and brings it back when it changes', () => {
    const db = getWritableDb();
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    expect(draftItems(db, [article()])).toEqual([]);
    const [changed] = draftItems(db, [article({ content: '第一段。\n\n第二段，改了。' })]);
    expect(changed).toMatchObject({ status: 'changed', changeCount: 1 });
  });

  it('ignores an edit to the title alone', () => {
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    expect(draftItems(getWritableDb(), [article({ title: '新标题', titleUpdateTime: 999 })])).toEqual([]);
  });

  it('keeps a skipped article out until its text changes', () => {
    const db = getWritableDb();
    setDraftSkip('purewriter:a1', draftContentSha256(article().content), 'user');
    expect(draftItems(db, [article()])[0]!.skipped).toBe(true);
    expect(draftItems(db, [article({ content: '改过了' })])[0]!.skipped).toBe(false);
  });

  it('keeps a conflict whose first copy is blank', () => {
    const variants = [
      { deviceLabel: '手机', content: ' ' },
      { deviceLabel: '平板', content: '乙' },
    ];
    expect(draftItems(getWritableDb(), [article({ content: ' ', variants })])[0]).toMatchObject({ status: 'conflict' });
  });

  it('settles a conflict when one device text is committed', () => {
    const db = getWritableDb();
    const variants = [
      { deviceLabel: '手机', content: '甲' },
      { deviceLabel: '平板', content: '乙' },
    ];
    expect(draftItems(db, [article({ content: '甲', variants })])[0]!.status).toBe('conflict');
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: '乙', baseVersion: 0 }, 'user');
    expect(draftItems(db, [article({ content: '甲', variants })])).toEqual([]);
  });

  it('survives leaving the book: an article that is gone simply is not listed', () => {
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    expect(draftItems(getWritableDb(), [])).toEqual([]);
    expect(getWritableDb().prepare('SELECT COUNT(*) AS n FROM draft_versions').get()).toEqual({ n: 1 });
  });
});

describe('DraftLibraryReader', () => {
  it('refuses a sync folder with more device folders than a real account has', async () => {
    const entries = Array.from({ length: 17 }, (_, n) => ({
      path: `p${n}/Base-b${n}.pwb`,
      name: `Base-b${n}.pwb`,
      folder: `p${n}`,
      contentHash: `h${n}`,
      serverModified: '',
    }));
    const download = vi.fn();
    const reader = new DraftLibraryReader(
      { list: async () => entries, download },
      () => ({ folderId: null, bookName: '示例书' }),
      () => {},
    );
    await expect(reader.read()).rejects.toThrow('too many devices');
    expect(download).not.toHaveBeenCalled();
  });
});
