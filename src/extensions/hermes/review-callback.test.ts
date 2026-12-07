import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { createHermesReviewCallback, parseReviewCallback } from './review-callback.js';
import { getReviewItem, insertReviewItem } from './review-ledger.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-10-19T04:00:00.000Z');

function context(data: string, authorized = true) {
  return {
    callback: { data, message: { chat: { id: -100999 } } },
    authorize: vi.fn(async () =>
      authorized ? { senderUserId: 'telegram:42', isDm: false, platformId: 'telegram:-100999' } : null,
    ),
    toast: vi.fn(async () => {}),
    replaceKeyboard: vi.fn(async (_keyboard: { inline_keyboard: unknown[][] }, _toast?: string) => {}),
  };
}

beforeEach(() => {
  initMigratedTestDb();
  insertReviewItem({
    id: 'hr-abc-1',
    runId: '20261019-020000',
    sourceMessageId: 'action-1',
    patternKey: 'p-one',
    kind: 'antipattern',
    attribution: 'infrastructure',
    title: 't',
    body: 'b',
    suggestion: null,
    evidence: [],
    status: 'reported',
    reason: null,
    regression: false,
    messageId: 'hermes-review:hr-abc-1',
    createdAt: NOW.toISOString(),
  });
});

afterEach(() => closeDb());

describe('hermes review buttons', () => {
  it('parses only well-formed review callback data', () => {
    expect(parseReviewCallback('hv:hr-abc-1:u')).toEqual({ id: 'hr-abc-1', action: 'u' });
    expect(parseReviewCallback('hv:hr-abc-1:x')).toBeNull();
    expect(parseReviewCallback('rv:hr-abc-1:u')).toBeNull();
  });

  it('records the answer and collapses the keyboard to one button that can reopen it', async () => {
    const ctx = context('hv:hr-abc-1:f');
    await createHermesReviewCallback(() => NOW).handle(ctx as never);

    expect(getReviewItem('hr-abc-1')).toMatchObject({ status: 'fixed', decidedBy: 'telegram:42' });
    expect(ctx.replaceKeyboard).toHaveBeenCalledWith(
      { inline_keyboard: [[{ text: '✓ 已处理', callback_data: 'hv:hr-abc-1:r' }]] },
      '✓ 已处理',
    );

    const reopen = context('hv:hr-abc-1:r');
    await createHermesReviewCallback(() => NOW).handle(reopen as never);
    expect(reopen.replaceKeyboard.mock.calls[0][0].inline_keyboard[0]).toHaveLength(4);
  });

  it('changes nothing when the tapper is not authorized', async () => {
    const ctx = context('hv:hr-abc-1:u', false);
    await createHermesReviewCallback(() => NOW).handle(ctx as never);
    expect(getReviewItem('hr-abc-1')?.status).toBe('reported');
    expect(ctx.replaceKeyboard).not.toHaveBeenCalled();
  });
});
