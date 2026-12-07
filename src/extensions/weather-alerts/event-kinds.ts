import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

const WEATHER_BUDGET_NEXT_STEP = '检查和风账户用量及请求频率；达到上限后暂停请求，次日或次月预算自动恢复。';

export const WEATHER_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'weather.source-degraded',
    description: 'A weather source keeps failing; the alert monitor may be using a fallback source.',
    issueSignature: ['source'],
    recovery: {
      recoveredBy: { kind: 'weather.source-recovered', dims: [{ detail: 'source' }] },
      expireAfterDays: 7,
      nextStep: '检查天气来源的错误、最后成功时间及备用源状态。',
      nextStepMessage: message('problemCopy.recovery.weatherSource', {}),
    },
    warnAlertCooldownMs: 0,
  },
  {
    kind: 'weather.source-recovered',
    description: 'A weather source answers again after failing.',
    issueSignature: ['source'],
    recovery: {
      resolvedReceipt: true,
      expireAfterDays: 1,
      nextStep: '来源已恢复，核对最新数据时间。',
      nextStepMessage: message('problemCopy.recovery.weatherRecovered', {}),
    },
  },
  {
    kind: 'weather.digest-data-missing',
    description: 'A part of a morning digest stayed unread after its retries; the caption names it.',
    issueSignature: ['place', 'part'],
    recovery: {
      recoveredBy: { kind: 'weather.digest-data-recovered', dims: [{ detail: 'place' }, { detail: 'part' }] },
      expireAfterDays: 7,
      nextStep: '早报的这部分数据重试后仍未取到，早报文字已写明。检查该天气来源能否连上；下一次早报读到时自动恢复。',
      nextStepMessage: message('problemCopy.recovery.weatherDigestData', {}),
    },
  },
  {
    kind: 'weather.digest-data-recovered',
    description: 'A morning digest read a part that an earlier digest could not.',
    issueSignature: ['place', 'part'],
    recovery: {
      resolvedReceipt: true,
      expireAfterDays: 1,
      nextStep: '来源已恢复，核对最新数据时间。',
      nextStepMessage: message('problemCopy.recovery.weatherRecovered', {}),
    },
  },
  {
    kind: 'weather.wechat-mirror-failed',
    description: 'The WeChat copy of a morning digest or warning change was not queued; the Telegram message went out.',
    issueSignature: ['scope'],
    recovery: {
      recoveredBy: { kind: 'weather.wechat-mirror-queued', dims: [{ detail: 'scope' }] },
      expireAfterDays: 7,
      nextStep:
        '早报或预警的微信副本没有发出：没有微信私聊，或有不止一个，或写入失败。按事件里的 reason 和 error 处理；修好后下一次早报或预警自动恢复，Telegram 那份不受影响。',
      nextStepMessage: message('problemCopy.recovery.weatherWechatMirror', {}),
    },
  },
  {
    kind: 'weather.wechat-mirror-queued',
    description: 'The WeChat copy of a morning digest or warning change was queued.',
    successOnly: true,
  },
  {
    kind: 'weather.budget-warning',
    description: 'The QWeather account is close to its monthly request budget.',
    issueSignature: ['account', 'month'],
    recovery: {
      expireAfterDays: 31,
      nextStep: WEATHER_BUDGET_NEXT_STEP,
      nextStepMessage: message('problemCopy.recovery.weatherBudget', {}),
    },
    warnAlertCooldownMs: 0,
  },
  {
    kind: 'weather.budget-exhausted',
    description: 'The QWeather account reached its request budget; requests pause until it resets.',
    issueSignature: ['account', 'month'],
    recovery: {
      expireAfterDays: 31,
      nextStep: WEATHER_BUDGET_NEXT_STEP,
      nextStepMessage: message('problemCopy.recovery.weatherBudget', {}),
    },
    warnAlertCooldownMs: 0,
  },
];
