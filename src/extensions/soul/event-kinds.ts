import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

const WAKE_FAILED_RECOVERY = {
  recoveredBy: { kind: 'soul.wake', dims: [] },
  expireAfterDays: 3,
  nextStep:
    '按 reason 判断：task-failed 或 stalled 看这次任务的会话日志；no-private-chat 说明 Soul 的对话没有绑私聊，或 soul_agent 的发送目的地里没有这个私聊，先补好；insert-failed 看 error，这一次会用同一个任务重试。其余原因下这次的内容不再交给 Soul，下一次照常。',
  nextStepMessage: message('problemCopy.recovery.soulWakeFailed', {}),
} as const;

const MAIL_WAKE_FAILED_RECOVERY = {
  recoveredBy: { kind: 'soul.wake', dims: [] },
  expireAfterDays: 3,
  nextStep:
    '按 reason 判断：task-failed 或 stalled 看这次任务的会话日志；no-private-chat 说明 Soul 的对话没有绑私聊，或 soul_agent 的发送目的地里没有这个私聊，先补好；insert-failed 看 error，这一批会用同一个任务重试。其余原因下这批邮件不再交给 Soul，下一批照常。',
  nextStepMessage: message('problemCopy.recovery.soulMailWakeFailed', {}),
} as const;

export const SOUL_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'soul.mail-wake',
    description: 'A Soul mail check settled (older name of soul.wake).',
    successOnly: true,
  },
  {
    kind: 'soul.mail-wake-failed',
    description: 'A Soul mail check did not complete (older name of soul.wake-failed).',
    recovery: MAIL_WAKE_FAILED_RECOVERY,
  },
  {
    kind: 'soul.judgement',
    description: "Soul's judgement of one wake, as the container recorded it.",
    successOnly: true,
  },
  {
    kind: 'soul.wake',
    description: 'A Soul wake settled: its reasons, the judgement and messages sent.',
    successOnly: true,
  },
  {
    kind: 'soul.wake-failed',
    description: 'A Soul wake did not complete.',
    recovery: WAKE_FAILED_RECOVERY,
  },
];
