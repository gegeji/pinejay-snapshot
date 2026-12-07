import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupChronicleTestDb, teardownChronicleTestDb } from '../db/test-support.js';
import { commitDraftVersion, setDraftSkip } from '../db/writes-drafts.js';
import { draftContentSha256 } from '../db/draft-versions.js';
import { DraftSourceFormatError, type MergedArticle } from './purewriter-sync.js';
import * as watcher from './watcher.js';

const state = vi.hoisted(() => ({
  articles: [] as MergedArticle[],
  fail: null as Error | null,
  sent: [] as Array<{ id: string; content: Record<string, unknown> }>,
  delivered: true,
  status: null as string | null,
  cancelled: [] as string[],
  settings: {} as Record<string, string>,
  dir: '',
}));

vi.mock('../bootstrap.js', () => ({
  resolveChronicleRouting: () => ({ sessionId: 's', platformId: 'p', channelType: 'telegram', threadId: 't' }),
}));
vi.mock('../host.js', () => ({
  chronicleConfig: {
    get: () => ({
      settings: { get: (key: string) => state.settings[key] },
      install: { runtimeBoard: { publicOrigin: 'https://panel.test' } },
    }),
  },
  chronicleHost: () => ({
    state: { dir: () => state.dir },
    messages: {
      send: (_group: string, _session: string, message: { id: string; content: string }) =>
        state.sent.push({ id: message.id, content: JSON.parse(message.content) }),
      receipt: (_group: string, _session: string, ids: string[]) =>
        state.status
          ? ids.map((messageId) => ({ messageId, status: state.status, platformMessageId: null, deliveredAt: null }))
          : state.delivered
            ? ids.map((messageId) => ({
                messageId,
                status: 'delivered',
                platformMessageId: 'platform-1',
                deliveredAt: 'x',
              }))
            : [],
      cancel: (_group: string, _session: string, id: string) => {
        state.cancelled.push(id);
        return 'cancelled';
      },
    },
  }),
}));
vi.mock('./dropbox.js', async (actual) => ({
  ...(await actual<typeof import('./dropbox.js')>()),
  createDropboxSource: () => ({}),
}));
vi.mock('./library.js', async (actual) => ({
  ...(await actual<typeof import('./library.js')>()),
  DraftLibraryReader: class {
    async read() {
      if (state.fail) throw state.fail;
      return { folderId: 'book', books: [], articles: state.articles };
    }
  },
}));

const NOW = Date.UTC(2026, 10, 7, 12, 0, 0);
const MINUTE = 60_000;

const article = (over: Partial<MergedArticle> = {}): MergedArticle => ({
  id: 'a1',
  title: '示例',
  content: '第一段。',
  folderId: 'book',
  updateTime: NOW - 11 * MINUTE,
  titleUpdateTime: 0,
  folderIdUpdateTime: 0,
  createTime: NOW - 60 * MINUTE,
  variants: null,
  ...over,
});

let dir: string;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  watcher._resetDraftWatcherForTest();
  dir = setupChronicleTestDb('draft-watcher-').testDir;
  state.articles = [];
  state.fail = null;
  state.sent = [];
  state.delivered = true;
  state.status = null;
  state.cancelled = [];
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-watcher-state-'));
  state.settings = {
    CHRONICLE_DROPBOX_APP_KEY: 'k',
    CHRONICLE_DROPBOX_APP_SECRET: 's',
    CHRONICLE_DROPBOX_REFRESH_TOKEN: 'r',
  };
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(state.dir, { recursive: true, force: true });
  teardownChronicleTestDb(dir);
});

const cards = () => state.sent.filter((m) => !('operation' in m.content));
const edits = () => state.sent.filter((m) => m.content.operation === 'edit');
const deletes = () => state.sent.filter((m) => m.content.operation === 'delete');

describe('the draft card', () => {
  it('waits until the text has been quiet for two minutes', async () => {
    state.articles = [article({ updateTime: NOW - MINUTE })];
    await watcher.draftWatcherTick();
    expect(state.sent).toEqual([]);
    state.articles = [article()];
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.content.silent).toBe(true);
    expect(JSON.stringify(cards()[0]!.content)).toContain('https://panel.test/runtime/m/chronicle/drafts');
  });

  it('keeps one card: new writing deletes the old card and sends a new one at the bottom', async () => {
    state.articles = [article()];
    await watcher.draftWatcherTick();
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(1);
    state.articles = [article({ content: '第一段，又改了。' })];
    await watcher.draftWatcherTick();
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]!.content.messageId).toBe('platform-1');
    expect(deletes()[0]!.content.text).toContain('已更新');
    expect(cards()).toHaveLength(2);
    expect(edits()).toEqual([]);
  });

  it('updates the card where it is when an article only leaves the list', async () => {
    state.articles = [article(), article({ id: 'a2', content: '第二篇。' })];
    await watcher.draftWatcherTick();
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    await watcher.draftWatcherTick();
    expect(deletes()).toEqual([]);
    expect(cards()).toHaveLength(1);
    expect(JSON.stringify(edits()[0]!.content)).toContain('还有 1 篇');
  });

  it('counts articles from a replaced card when the round closes', async () => {
    state.articles = [article()];
    await watcher.draftWatcherTick();
    state.articles = [article(), article({ id: 'a2', content: '第二篇。' })];
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(2);
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    commitDraftVersion({ documentKey: 'purewriter:a2', rawText: '第二篇。', baseVersion: 0 }, 'user');
    await watcher.draftWatcherTick();
    expect(JSON.stringify(edits().at(-1)!.content)).toContain('提交 2 篇，跳过 0 篇');
  });

  it('does not react to opening an article or changing only its title', async () => {
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    state.articles = [article({ title: '新标题', titleUpdateTime: NOW, updateTime: NOW })];
    await watcher.draftWatcherTick();
    expect(state.sent).toEqual([]);
  });

  it('stays quiet about a skipped article until its text changes', async () => {
    setDraftSkip('purewriter:a1', draftContentSha256(article().content), 'user');
    state.articles = [article()];
    await watcher.draftWatcherTick();
    expect(state.sent).toEqual([]);
    state.articles = [article({ content: '改过了。' })];
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(1);
  });

  it('closes the card when everything is handled, counting what was submitted', async () => {
    state.articles = [article()];
    await watcher.draftWatcherTick();
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    await watcher.draftWatcherTick();
    expect(JSON.stringify(edits()[0]!.content)).toContain('已全部处理');
    expect(JSON.stringify(edits()[0]!.content)).toContain('提交 1 篇，跳过 0 篇');
    state.articles = [article({ id: 'a2', content: '下一篇。' })];
    await watcher.draftWatcherTick();
    expect(deletes()).toHaveLength(1);
    expect(cards()).toHaveLength(2);
  });

  it('reports an unreadable format once, and again only after it recovers and breaks anew', async () => {
    state.fail = new DraftSourceFormatError('unknown');
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    expect(cards()).toHaveLength(1);
    expect(JSON.stringify(cards()[0]!.content)).toContain('粘贴提交');
    state.fail = null;
    await watcher.draftWatcherTick();
    state.fail = new DraftSourceFormatError('unknown');
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    expect(cards()).toHaveLength(2);
  });

  it('stays silent on a network failure, then says so once it has lasted', async () => {
    state.fail = new Error('network');
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    expect(state.sent).toEqual([]);
    for (let minutes = 9; minutes <= 36; minutes += 9) {
      vi.setSystemTime(NOW + minutes * MINUTE);
      await expect(watcher.draftWatcherTick()).rejects.toThrow();
    }
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    expect(cards()).toHaveLength(1);
    expect(JSON.stringify(cards()[0]!.content)).toContain('暂时连不上');
  });

  it('does not count time the Host was down as failing', async () => {
    state.fail = new Error('network');
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    vi.setSystemTime(NOW + 5 * watcher.DRAFT_UNAVAILABLE_MS);
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    expect(state.sent).toEqual([]);
  });

  it('sends again when delivery gave up on the card', async () => {
    state.articles = [article()];
    await watcher.draftWatcherTick();
    state.status = 'cancelled';
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(2);
  });

  it('forgets a passing failure once a read works', async () => {
    state.fail = new Error('network');
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    state.fail = null;
    await watcher.draftWatcherTick();
    vi.setSystemTime(NOW + watcher.DRAFT_UNAVAILABLE_MS);
    state.fail = new Error('network');
    await expect(watcher.draftWatcherTick()).rejects.toThrow();
    expect(state.sent).toEqual([]);
  });

  it('replaces a card that never reached the chat instead of waiting on it forever', async () => {
    state.delivered = false;
    state.articles = [article()];
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(1);
    state.articles = [article({ content: '改过了。' })];
    await watcher.draftWatcherTick();
    expect(state.cancelled).toHaveLength(1);
    expect(cards()).toHaveLength(2);
  });

  it('survives a restart without sending a second card', async () => {
    state.articles = [article()];
    await watcher.draftWatcherTick();
    watcher._resetDraftWatcherForTest();
    await watcher.draftWatcherTick();
    expect(cards()).toHaveLength(1);
  });
});

describe('/drafts', () => {
  const ask = async () => {
    const replies: string[] = [];
    await watcher.draftsCommand({ reply: (text) => replies.push(text) });
    return replies;
  };

  it('skips the wait and opens a fresh card', async () => {
    state.articles = [article({ updateTime: NOW - MINUTE })];
    expect(await ask()).toEqual([]);
    expect(cards()).toHaveLength(1);
  });

  it('withdraws an older card that has not gone out yet', async () => {
    state.delivered = false;
    state.articles = [article()];
    await watcher.draftWatcherTick();
    await ask();
    expect(state.cancelled).toHaveLength(1);
    expect(cards()).toHaveLength(2);
  });

  it('deletes an older delivered card', async () => {
    state.articles = [article()];
    await watcher.draftWatcherTick();
    await ask();
    expect(deletes()).toHaveLength(1);
    expect(edits()).toEqual([]);
    expect(cards()).toHaveLength(2);
  });

  it('names the day of an edit that was not today', async () => {
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    state.articles = [article({ updateTime: NOW - 3 * 24 * 60 * MINUTE })];
    const [reply] = await ask();
    expect(reply).not.toContain('今天');
    expect(reply).toContain('11 月 4 日');
  });

  it('says when there is nothing, with the latest edit it read', async () => {
    commitDraftVersion({ documentKey: 'purewriter:a1', rawText: article().content, baseVersion: 0 }, 'user');
    state.articles = [article()];
    const [reply] = await ask();
    expect(reply).toContain('《日记》没有待提交的文章');
    expect(reply).toContain('读到的最新修改是今天');
  });

  it('answers every time while a failure is already reported', async () => {
    state.fail = new DraftSourceFormatError('unknown');
    expect(await ask()).toEqual([]);
    expect(cards()).toHaveLength(1);
    const [again] = await ask();
    expect(again).toContain('现在读不了');
    expect(again).toContain('同步格式变了');
    expect(cards()).toHaveLength(1);
  });

  it('says when Dropbox is not set up', async () => {
    state.settings = {};
    expect(await ask()).toEqual(['还没有配置 Dropbox，现在只能粘贴提交。']);
  });
});
