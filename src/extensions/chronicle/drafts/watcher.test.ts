import { describe, expect, it } from 'vitest';

import { DraftSourceAuthError } from './dropbox.js';
import type { DraftItem } from './library.js';
import { DraftSourceFormatError } from './purewriter-sync.js';
import { classifyDraftFailure, draftLabel, draftSignature, pendingCard } from './watcher.js';

const item = (over: Partial<DraftItem> = {}): DraftItem => ({
  documentKey: 'purewriter:a',
  articleId: 'a',
  title: '周末去苏州看展',
  firstLine: '周六早上出发',
  createdAt: Date.UTC(2026, 10, 3),
  updatedAt: Date.UTC(2026, 10, 7, 6, 32),
  chars: 1240,
  ending: '回来的路上一直在下雨。',
  status: 'new',
  changeCount: 0,
  contentSha256: 'x',
  skipped: false,
  skippedAt: null,
  ...over,
});

const options = { reduced: false, pageUrl: 'https://panel.test/page', timeZone: 'UTC' };

describe('pendingCard', () => {
  it('fits a long list into one Telegram message', () => {
    const items = Array.from({ length: 60 }, (_, n) =>
      item({ documentKey: `purewriter:${n}`, articleId: String(n), title: '标'.repeat(300) }),
    );
    const card = pendingCard(items, '示例书', options);
    expect(card.body?.at(-1)).toContain('另有 55 篇');
    expect([card.headline, ...(card.body ?? [])].join('\n').length).toBeLessThan(1500);
  });

  it('lists each article with what the user checks it against', () => {
    const card = pendingCard(
      [
        item(),
        item({
          documentKey: 'purewriter:b',
          title: '11 月 5 日',
          status: 'changed',
          changeCount: 3,
          ending: '先写到这里。',
        }),
      ],
      '示例书',
      options,
    );
    expect(card.headline).toBe('《示例书》有 2 篇待提交');
    expect(card.body).toEqual([
      '1. 新稿：周末去苏州看展',
      '1,240 字，06:32 改过',
      '结尾：……回来的路上一直在下雨。',
      '2. 有改动：11 月 5 日',
      '改了 3 处，06:32 改过',
      '结尾：……先写到这里。',
    ]);
    expect(card.buttons).toEqual([[{ text: '打开审阅', url: 'https://panel.test/page' }]]);
  });

  it('says how many remain after one is handled', () => {
    expect(pendingCard([item()], '示例书', { ...options, reduced: true }).headline).toBe('《示例书》还有 1 篇待提交');
  });

  it('holds no internal identifiers', () => {
    const text = JSON.stringify(
      pendingCard([item({ documentKey: 'purewriter:secret-id', articleId: 'secret-id' })], '示例书', options),
    );
    expect(text).not.toContain('secret-id');
  });
});

describe('draftLabel', () => {
  it('names an untitled article by its date and first sentence', () => {
    expect(draftLabel({ title: '', firstLine: '今天早上起得很早', createdAt: Date.UTC(2026, 10, 3) }, 'UTC')).toBe(
      '11 月 3 日，今天早上起得很早',
    );
  });
});

describe('draftSignature', () => {
  it('changes with the content, so an edit updates the card', () => {
    expect(draftSignature([item()])).not.toBe(draftSignature([item({ contentSha256: 'y' })]));
  });
});

describe('classifyDraftFailure', () => {
  it('reports what the user can act on and retries the rest', () => {
    expect(classifyDraftFailure(new DraftSourceFormatError('x'))).toBe('format');
    expect(classifyDraftFailure(new DraftSourceAuthError('x'))).toBe('auth');
    expect(classifyDraftFailure(new Error('network'))).toBeNull();
  });
});
