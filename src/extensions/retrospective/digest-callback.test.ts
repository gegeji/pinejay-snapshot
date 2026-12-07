import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleTelegramCallback } from '../../core/channels/telegram-callback.js';
import type { InlineKeyboard, TelegramCallbackQuery } from '../../shared/contracts/channel-callback.js';
import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { createReviewCallback, RETIRED_DIGEST_BUTTON_TEXT } from './digest-callback.js';
import { createSuggestion, getSuggestion } from './suggestions.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const GROUP = 'g-rv';
const CHAT = -1001;
const HOST = { kind: 'host', id: 'retrospective' } as const;

let edit: ReturnType<typeof vi.fn<(args: unknown) => Promise<unknown>>>;
let answer: ReturnType<typeof vi.fn<(args: unknown) => Promise<unknown>>>;

function tap(data: string, keyboard: InlineKeyboard) {
  const callback: TelegramCallbackQuery = {
    id: 'cb-1',
    from: { id: 7 },
    message: {
      message_id: 55,
      chat: { id: CHAT, type: 'supergroup' },
      reply_markup: { inline_keyboard: keyboard },
    },
    data,
  };
  return handleTelegramCallback({
    callback,
    editMessageReplyMarkup: edit,
    answerCallbackQuery: answer,
    callbacks: [createReviewCallback()],
  });
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: GROUP, name: GROUP, folder: GROUP, created_at: '2026-06-01T00:00:00Z' });
  edit = vi.fn(async (_args: unknown): Promise<unknown> => true);
  answer = vi.fn(async (_args: unknown): Promise<unknown> => true);
});

afterEach(() => {
  closeDb();
});

describe('rv: buttons on old digests', () => {
  it('answers every tap with the retirement notice and decides nothing', async () => {
    const { suggestion } = createSuggestion({
      agentGroupId: GROUP,
      runId: null,
      category: 'fact',
      body: 'x',
      actor: HOST,
    });
    const accept = `rv:${suggestion.id}:1:a`;
    const reject = `rv:${suggestion.id}:1:r`;
    const keyboard: InlineKeyboard = [
      [
        { text: '1 采纳', callback_data: accept },
        { text: '1 拒绝', callback_data: reject },
      ],
    ];
    for (const data of [accept, reject, 'rv:_done', 'rv:rsug-0-missing:1:a']) {
      await expect(tap(data, keyboard)).resolves.toBeUndefined();
    }

    expect(getSuggestion(suggestion.id)).toMatchObject({ status: 'suggested', version: 1 });
    expect(edit).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledTimes(4);
    for (const [args] of answer.mock.calls) {
      expect(args).toMatchObject({ text: RETIRED_DIGEST_BUTTON_TEXT, show_alert: true });
    }
  });

  it('does not fail when the answer itself is refused', async () => {
    answer.mockRejectedValue(new Error('Bad Request: query is too old and response timeout expired'));
    await expect(tap('rv:rsug-0-x:1:a', [])).resolves.toBeUndefined();
  });
});
