import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const CHRONICLE_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'chronicle.apply-failed',
    description: 'A Chronicle write could not be applied after its retries.',
    owner: 'chronicle-host',
    issueSignature: ['op', 'code'],
    recovery: {
      recoveredBy: { kind: 'chronicle.applied', dims: [{ detail: 'messageId' }] },
      expireAfterDays: 7,
      nextStep: '检查 chronicle 写入错误详情与重试状态。',
      nextStepMessage: message('problemCopy.recovery.chronicleApplyFailed', {}),
    },
  },
  {
    kind: 'chronicle.access-denied',
    description: 'A Chronicle operation was refused for its caller.',
    owner: 'chronicle-host',
    recovery: {
      expireAfterDays: 7,
      nextStep: '查看被拒绝的操作、入口和原因；确认该智能体的提示词或代码是否在调用它无权调用的 Chronicle 操作。',
      nextStepMessage: message('problemCopy.recovery.chronicleAccessDenied', {}),
    },
  },
  {
    kind: 'chronicle.actor-overridden',
    description: 'A Chronicle write claimed an audit actor other than its agent group and was signed by the Host.',
    owner: 'chronicle-host',
    recovery: {
      expireAfterDays: 7,
      nextStep: '查看声称的署名和主机实际署名；确认该智能体的提示词或代码为什么用别的写入者的名字写史库。',
      nextStepMessage: message('problemCopy.recovery.chronicleActorOverridden', {}),
    },
  },
  {
    kind: 'chronicle.finding-case-stalled',
    description: 'Chronicle statement-check findings are waiting without a result.',
    owner: 'chronicle-finding-cases',
    issueSignature: [{ detail: 'reason', whenEmpty: 'unknown' }],
    recovery: {
      expireAfterDays: 1,
      nextStep: '打开系统核查页，看处理失败的疑点和运行问题里记下的原因；多半是某个模型的凭据失效或额度用完。',
      nextStepMessage: message('problemCopy.recovery.findingCaseStalled', {}),
    },
  },

  {
    kind: 'chronicle.applied',
    description: 'A Chronicle write was applied.',
    owner: 'chronicle-host',
    successOnly: true,
  },
  {
    kind: 'chronicle.apply-retry-scheduled',
    description: 'A Chronicle write failed and was scheduled for another attempt.',
    owner: 'chronicle-host',
    successOnly: true,
  },
];
