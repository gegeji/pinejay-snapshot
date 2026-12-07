import i18next from 'i18next';
import { defaultLocale, message, type SupportedLocale } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';
import { voiceReplyCopyResources } from '../../shared/i18n/voice-reply-copy.js';

const engine = i18next.createInstance();
void engine.init({
  resources: voiceReplyCopyResources,
  lng: defaultLocale,
  fallbackLng: false,
  initAsync: false,
  interpolation: { escapeValue: false },
});

type VoiceReplyRef = Parameters<typeof renderMessage>[1];
type StaticKey =
  | 'voiceReply.reread.label'
  | 'voiceReply.reread.running'
  | 'voiceReply.reread.done'
  | 'voiceReply.reread.budget'
  | 'voiceReply.reread.failed'
  | 'voiceReply.notice.expressiveBudget'
  | 'voiceReply.notice.expressiveUnconfigured'
  | 'voiceReply.notice.standardBudget'
  | 'voiceReply.notice.synthesisFailed'
  | 'voiceReply.reason.missingApiKey'
  | 'voiceReply.caption.expressive';

export function voiceReplyText(ref: VoiceReplyRef, locale: SupportedLocale = defaultLocale): string {
  return renderMessage(engine, ref, undefined, locale);
}

export function voiceReplyCopy(key: StaticKey, locale: SupportedLocale = defaultLocale): string {
  return voiceReplyText(message(key, {}), locale);
}

export function unavailableNotice(reason: string, locale: SupportedLocale = defaultLocale): string {
  return voiceReplyText(message('voiceReply.notice.unavailable', { reason }), locale);
}
