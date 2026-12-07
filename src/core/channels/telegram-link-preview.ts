import { linkPreviewsDisabled } from '../../shared/channels/link-previews.js';

const TEXT_METHODS: ReadonlySet<string> = new Set(['sendMessage', 'sendRichMessage', 'editMessageText']);

export function withLinkPreviewChoice<T>(method: string, payload: T): T {
  if (!linkPreviewsDisabled() || !TEXT_METHODS.has(method)) return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload instanceof FormData) return payload;
  return { ...payload, link_preview_options: { is_disabled: true } };
}

export function applyLinkPreviewChoiceToAdapter(adapter: object): boolean {
  const target = adapter as {
    telegramFetch?: (method: string, payload?: unknown, request?: unknown) => Promise<unknown>;
  };
  const original = target.telegramFetch;
  if (typeof original !== 'function') return false;
  target.telegramFetch = function (this: unknown, method: string, payload?: unknown, request?: unknown) {
    return original.call(this, method, withLinkPreviewChoice(method, payload), request);
  };
  return true;
}
