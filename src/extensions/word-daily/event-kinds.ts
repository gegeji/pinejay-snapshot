import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const WORD_DAILY_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'word-daily.target-unavailable',
    description: "The daily word set's target channel cannot be delivered to.",
    recovery: {
      recoveredBy: { kind: 'word-daily.queued', dims: [{ detail: 'targetChannelId' }] },
      expireAfterDays: 7,
      nextStep:
        '按 targetChannelId 检查每日词组的目标逻辑频道：频道是否存在、有没有主绑定、绑定的聊天是否已登记；目标由 WORD_DAILY_DELIVER_VIA 指定，未设时为 word-daily。',
      nextStepMessage: message('problemCopy.recovery.wordDailyTarget', {}),
    },
    warnAlertCooldownMs: 0,
  },
  {
    kind: 'word-daily.queued',
    description: 'The daily word set was queued for its target channel.',
    successOnly: true,
  },
];
