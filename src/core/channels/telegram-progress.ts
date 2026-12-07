import fs from 'fs';
import path from 'path';

import type { PreviewContent, PreviewResult } from '../../shared/channels/adapter.js';
import {
  escapeTelegramRichHtml,
  isTelegramRichFormattingRejection,
} from '../../shared/channels/telegram-rich-message.js';
import { parseTelegramRetryAfterMs } from '../../shared/channels/telegram-retry-after.js';
import { log } from '../../shared/log.js';
import {
  previewDoneLine,
  previewElapsedLine,
  previewInterruptedLine,
  previewStatusWord,
  previewToolText,
  type PreviewLocale,
} from '../../shared/i18n/streaming-preview-copy.js';

export const PROGRESS_REQUEST_TIMEOUT_MS = 5000;

export const PROGRESS_DEFAULT_RETRY_AFTER_MS = 30_000;

export const PROGRESS_MAX_TOOL_LINES = 5;

export function escapeProgressInline(text: string): string {
  return text.replace(/([\\`*_{}[\]()#+\-.!|<>~=])/g, '\\$1');
}

export function buildProgressMarkdown(content: PreviewContent, locale: PreviewLocale): string {
  const toolLines = content.tools
    .slice(-PROGRESS_MAX_TOOL_LINES)
    .map(
      (tool) =>
        `**${previewStatusWord(locale, tool.status)}** ${previewToolText(locale, tool.name, tool.detail, escapeProgressInline)}`,
    );
  const elapsed = `_${previewElapsedLine(locale, content.elapsedMs)}_`;
  return toolLines.length > 0 ? `${toolLines.join('  \n')}\n\n${elapsed}` : elapsed;
}

export function telegramPreviewEnabled(env: { NANOCLAW_TELEGRAM_PREVIEW?: string }): boolean {
  return env.NANOCLAW_TELEGRAM_PREVIEW !== '0';
}

export interface ProgressTarget {
  chatId: string;
  messageThreadId?: number;
  turnId: string;
}

interface ProgressRecord {
  chatId: string;
  messageThreadId?: number;
  messageId: number;
  turnId: string;
}

export interface TelegramProgressOptions {
  token: string;
  locale?: PreviewLocale;
  statePath: string;
  apiBase?: string;
}

type ApiResult =
  | { ok: true; json: { result?: { message_id?: number } } }
  | { ok: false; status: number; body: string; reason: string; retryAfterMs?: number };

export function createTelegramProgress(options: TelegramProgressOptions) {
  const locale = options.locale ?? 'zh-CN';
  const base = `${options.apiBase ?? 'https://api.telegram.org'}/bot${options.token}`;
  const shown = new Map<string, ProgressRecord & { markdown: string }>();
  let leftovers: ProgressRecord[] = [];

  const persist = () => {
    try {
      const records: ProgressRecord[] = [
        ...leftovers,
        ...[...shown.values()].map(({ markdown: _markdown, ...rest }) => rest),
      ];
      fs.mkdirSync(path.dirname(options.statePath), { recursive: true });
      const tmp = `${options.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(records));
      fs.renameSync(tmp, options.statePath);
    } catch (err) {
      log.debug('Progress message record not saved', { err });
    }
  };

  const call = async (method: string, body: unknown, signal?: AbortSignal): Promise<ApiResult> => {
    let res: Response;
    try {
      const timeout = AbortSignal.timeout(PROGRESS_REQUEST_TIMEOUT_MS);
      res = await fetch(`${base}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      return { ok: false, status: 0, body: '', reason: `network: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (res.ok) return { ok: true, json: (await res.json().catch(() => ({}))) as { result?: { message_id?: number } } };
    const text = await res.text().catch(() => '');
    const reason = `status ${res.status}: ${text.trim().slice(0, 200)}`;
    const retryAfterMs =
      res.status === 429 ? (parseTelegramRetryAfterMs(res, text) ?? PROGRESS_DEFAULT_RETRY_AFTER_MS) : undefined;
    return { ok: false, status: res.status, body: text, reason, retryAfterMs };
  };

  const withRich = async (
    method: string,
    fields: Record<string, unknown>,
    markdown: string,
    signal?: AbortSignal,
  ): Promise<ApiResult> => {
    const base = { ...fields, link_preview_options: { is_disabled: true } };
    const first = await call(method, { ...base, rich_message: { markdown } }, signal);
    if (first.ok || first.status !== 400 || !isTelegramRichFormattingRejection(first.body)) return first;
    return call(method, { ...base, rich_message: { html: escapeTelegramRichHtml(markdown) } }, signal);
  };

  const failure = (r: Extract<ApiResult, { ok: false }>): PreviewResult => {
    if (r.retryAfterMs !== undefined) {
      return { ok: false, permanent: false, reason: r.reason, retryAfterMs: r.retryAfterMs };
    }
    return { ok: false, permanent: r.status >= 400 && r.status < 500, reason: r.reason };
  };

  const notModified = (r: Extract<ApiResult, { ok: false }>) =>
    r.status === 400 && /message is not modified/i.test(r.body);

  return {
    async update(target: ProgressTarget, content: PreviewContent, signal?: AbortSignal): Promise<PreviewResult> {
      const markdown = buildProgressMarkdown(content, locale);
      const known = shown.get(target.turnId);
      if (known) {
        if (known.markdown === markdown) return { ok: true };
        const r = await withRich(
          'editMessageText',
          { chat_id: known.chatId, message_id: known.messageId },
          markdown,
          signal,
        );
        if (r.ok || notModified(r)) {
          known.markdown = markdown;
          return { ok: true };
        }
        return failure(r);
      }
      const r = await withRich(
        'sendRichMessage',
        {
          chat_id: target.chatId,
          ...(target.messageThreadId !== undefined ? { message_thread_id: target.messageThreadId } : {}),
        },
        markdown,
        signal,
      );
      if (!r.ok) return failure(r);
      const messageId = r.json.result?.message_id;
      if (typeof messageId !== 'number') return { ok: false, permanent: true, reason: 'no message id in answer' };
      shown.set(target.turnId, {
        chatId: target.chatId,
        messageThreadId: target.messageThreadId,
        messageId,
        turnId: target.turnId,
        markdown,
      });
      persist();
      return { ok: true };
    },

    async close(turnId: string): Promise<void> {
      const known = shown.get(turnId);
      if (!known) return;
      shown.delete(turnId);
      persist();
      const deleted = await call('deleteMessage', { chat_id: known.chatId, message_id: known.messageId });
      if (deleted.ok || (deleted.status === 400 && /message to delete not found/i.test(deleted.body))) return;
      const edited = await call('editMessageText', {
        chat_id: known.chatId,
        message_id: known.messageId,
        rich_message: { markdown: previewDoneLine(locale) },
      });
      if (!edited.ok && !notModified(edited)) {
        log.debug('Progress message left on screen', { turnId, reason: edited.reason });
      }
    },

    async cleanupLeftovers(): Promise<void> {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(options.statePath, 'utf8'));
        if (Array.isArray(parsed)) {
          leftovers = (parsed.slice(0, 50) as ProgressRecord[]).filter(
            (rec) => typeof rec?.chatId === 'string' && typeof rec.messageId === 'number',
          );
        }
      } catch {
        return;
      }
      for (const rec of [...leftovers]) {
        const edited = await call('editMessageText', {
          chat_id: rec.chatId,
          message_id: rec.messageId,
          rich_message: { markdown: previewInterruptedLine(locale) },
        });
        if (!edited.ok && !notModified(edited)) {
          const deleted = await call('deleteMessage', { chat_id: rec.chatId, message_id: rec.messageId });
          if (!deleted.ok) log.debug('Leftover progress message left on screen', { reason: deleted.reason });
        }
        leftovers = leftovers.filter((other) => other !== rec);
        persist();
      }
      persist();
    },
  };
}

export type TelegramProgress = ReturnType<typeof createTelegramProgress>;
