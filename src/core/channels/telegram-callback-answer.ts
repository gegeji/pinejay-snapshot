import type { AnswerCallbackQueryArgs } from '../../shared/contracts/channel-callback.js';
import { log } from '../../shared/log.js';

export const HOST_ANSWER_DEADLINE_MS = 5_000;

type Answer = (args: AnswerCallbackQueryArgs) => Promise<unknown>;

export interface TelegramCallbackAnswers {
  handle(callbackQueryId: string, work: (answer: Answer) => Promise<void>): Promise<void>;
}

interface PendingTap {
  answered: boolean;
  adapterAnswerDropped: boolean;
  timer: ReturnType<typeof setTimeout>;
}

type ProcessUpdate = (this: unknown, update: unknown, ...rest: unknown[]) => unknown;
type TelegramFetch = (this: unknown, method: string, payload?: unknown, ...rest: unknown[]) => Promise<unknown>;

function claimedTapId(update: unknown, isClaimed: (data: string) => boolean): string | null {
  const query = (update as { callback_query?: { id?: unknown; data?: unknown; message?: unknown } } | null)
    ?.callback_query;
  if (!query || typeof query.id !== 'string' || typeof query.data !== 'string' || !query.message) return null;
  return isClaimed(query.data) ? query.id : null;
}

function adapterAnswerId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const keys = Object.keys(payload);
  const id = (payload as { callback_query_id?: unknown }).callback_query_id;
  return keys.length === 1 && typeof id === 'string' ? id : null;
}

export function takeOverTelegramCallbackAnswers(
  adapter: object,
  options: { answer: Answer; isClaimed: (data: string) => boolean; deadlineMs?: number },
): TelegramCallbackAnswers {
  const deadlineMs = options.deadlineMs ?? HOST_ANSWER_DEADLINE_MS;
  const pending = new Map<string, PendingTap>();

  const answerWithoutText = async (id: string): Promise<void> => {
    try {
      await options.answer({ callback_query_id: id });
    } catch (err) {
      log.warn('Telegram callback answer failed', { err, id });
    }
  };

  const target = adapter as { processUpdate?: ProcessUpdate; telegramFetch?: TelegramFetch };
  const processUpdate = target.processUpdate;
  const telegramFetch = target.telegramFetch;
  if (typeof processUpdate !== 'function' || typeof telegramFetch !== 'function') {
    log.error('Telegram adapter lacks processUpdate or telegramFetch; button toasts stay behind its own answer');
    return { handle: (_id, work) => work(options.answer) };
  }

  target.processUpdate = function (this: unknown, update: unknown, ...rest: unknown[]) {
    try {
      const id = claimedTapId(update, options.isClaimed);
      if (id !== null && !pending.has(id)) {
        const timer = setTimeout(() => {
          const tap = pending.get(id);
          pending.delete(id);
          if (tap && !tap.answered) void answerWithoutText(id);
        }, deadlineMs);
        timer.unref?.();
        pending.set(id, { answered: false, adapterAnswerDropped: false, timer });
      }
    } catch (err) {
      log.warn('Telegram callback claim failed', { err });
    }
    return processUpdate.call(this, update, ...rest);
  };

  target.telegramFetch = function (this: unknown, method: string, payload?: unknown, ...rest: unknown[]) {
    if (method === 'answerCallbackQuery') {
      const id = adapterAnswerId(payload);
      const tap = id === null ? undefined : pending.get(id);
      if (tap && !tap.adapterAnswerDropped) {
        tap.adapterAnswerDropped = true;
        return Promise.resolve(true);
      }
    }
    return telegramFetch.call(this, method, payload, ...rest);
  };

  return {
    async handle(id, work) {
      try {
        await work((args) => {
          const tap = pending.get(id);
          if (tap) tap.answered = true;
          return options.answer(args);
        });
      } finally {
        const tap = pending.get(id);
        if (tap) {
          clearTimeout(tap.timer);
          pending.delete(id);
          if (!tap.answered) await answerWithoutText(id);
        }
      }
    },
  };
}
