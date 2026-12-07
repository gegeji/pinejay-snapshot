import { createTelegramAdapter } from '@chat-adapter/telegram';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AnswerCallbackQueryArgs } from '../../shared/contracts/channel-callback.js';
import { takeOverTelegramCallbackAnswers, type TelegramCallbackAnswers } from './telegram-callback-answer.js';

type Answer = (args: AnswerCallbackQueryArgs) => Promise<unknown>;

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubTelegram(): Array<Record<string, unknown>> {
  const answers: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: unknown }) => {
      if (String(url).endsWith('/answerCallbackQuery')) answers.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, result: true }));
    }),
  );
  return answers;
}

const hostAnswer: Answer = async (args) => {
  const res = await fetch('https://api.telegram.org/bot123:test/answerCallbackQuery', {
    method: 'POST',
    body: JSON.stringify({ ...args, show_alert: args.show_alert ?? false }),
  });
  return res.json();
};

const tapUpdate = (data: string) => ({
  update_id: 1,
  callback_query: {
    id: 'q1',
    from: { id: 11111, is_bot: false, first_name: 'Owner' },
    chat_instance: 'ci',
    data,
    message: { message_id: 5, date: 0, chat: { id: 7777, type: 'private' } },
  },
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function tap(options: {
  data: string;
  host: (raw: { id: string }, answers: TelegramCallbackAnswers | null) => Promise<void>;
  takeOver: boolean;
  answer?: Answer;
  deadlineMs?: number;
}): Promise<void> {
  const adapter = createTelegramAdapter({ botToken: '123:test', mode: 'polling' });
  const answers = options.takeOver
    ? takeOverTelegramCallbackAnswers(adapter, {
        answer: options.answer ?? hostAnswer,
        isClaimed: (data) => data.startsWith('zz:'),
        deadlineMs: options.deadlineMs,
      })
    : null;
  (adapter as unknown as { chat: unknown }).chat = {
    processAction: async (event: { raw: { id: string } }) => {
      await pause(5);
      await options.host(event.raw, answers);
    },
  };
  const tasks = (adapter as unknown as { processUpdate: (u: unknown) => Array<Promise<unknown>> }).processUpdate(
    tapUpdate(options.data),
  );
  await Promise.all(tasks);
  await pause(10);
}

const toastRecorded = (raw: { id: string }, answers: TelegramCallbackAnswers | null) =>
  answers
    ? answers.handle(raw.id, async (answer) => {
        await answer({ callback_query_id: raw.id, text: '✓ 已记录', show_alert: false });
      })
    : hostAnswer({ callback_query_id: raw.id, text: '✓ 已记录', show_alert: false }).then(() => undefined);

describe('answering Telegram button taps', () => {
  it("left alone, the adapter's empty answer reaches Telegram before the Host's toast", async () => {
    const answers = stubTelegram();
    await tap({ data: 'zz:1', host: toastRecorded, takeOver: false });
    expect(answers).toEqual([
      { callback_query_id: 'q1' },
      { callback_query_id: 'q1', text: '✓ 已记录', show_alert: false },
    ]);
  });

  it("sends the Host handler's toast as the only answer for a claimed tap", async () => {
    const answers = stubTelegram();
    await tap({ data: 'zz:1', host: toastRecorded, takeOver: true });
    expect(answers).toEqual([{ callback_query_id: 'q1', text: '✓ 已记录', show_alert: false }]);
  });

  it('answers once, without text, when the handler gives no toast', async () => {
    const answers = stubTelegram();
    await tap({
      data: 'zz:1',
      takeOver: true,
      host: (raw, handled) => handled!.handle(raw.id, async () => {}),
    });
    expect(answers).toEqual([{ callback_query_id: 'q1', show_alert: false }]);
  });

  it('answers at the deadline while the handler is still running', async () => {
    const answers = stubTelegram();
    let answeredBeforeDone: Array<Record<string, unknown>> = [];
    await tap({
      data: 'zz:1',
      takeOver: true,
      deadlineMs: 20,
      host: (raw, handled) =>
        handled!.handle(raw.id, async () => {
          await pause(60);
          answeredBeforeDone = [...answers];
        }),
    });
    expect(answeredBeforeDone).toEqual([{ callback_query_id: 'q1', show_alert: false }]);
    expect(answers).toHaveLength(1);
  });

  it("keeps the adapter's answer for taps no Host owner claims", async () => {
    const answers = stubTelegram();
    await tap({ data: 'ncq:question:0', takeOver: true, host: async () => {} });
    expect(answers).toEqual([{ callback_query_id: 'q1' }]);
  });

  it('finishes the handling when the answer itself fails', async () => {
    stubTelegram();
    const done = vi.fn();
    const failing: Answer = async () => {
      throw new Error('Telegram answerCallbackQuery failed: 400');
    };
    await expect(
      tap({
        data: 'zz:1',
        takeOver: true,
        answer: failing,
        host: (raw, handled) => handled!.handle(raw.id, async () => done()),
      }),
    ).resolves.toBeUndefined();
    expect(done).toHaveBeenCalledOnce();
  });
});
