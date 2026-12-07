import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const FEED_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'feed.score-write-failed',
    description: 'A feed item score could not be written to feed.db.',
    recovery: {
      expireAfterDays: 7,
      nextStep:
        '检查 feed.db 所在磁盘/挂载在事件发生时是否处于主机高负载竞态窗口；若持续复发（非孤立事件），需要专项定位写入竞态源头。',
      nextStepMessage: message('problemCopy.recovery.feedScoreWriteFailed', {}),
    },
  },
];
