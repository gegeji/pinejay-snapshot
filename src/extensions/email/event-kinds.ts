import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const EMAIL_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'email.digest-evidence-downgraded',
    description: 'Email digest quotes failed evidence checks; the emails stay unsummarised.',
    recovery: {
      expireAfterDays: 7,
      nextStep:
        '按 issues 核对未通过的引用：链接注记、标点等格式差异说明归一化需要补充；改写或编造说明 Agent 未照抄原文。被降级的邮件保持未摘要，会在下一窗口重读。',
      nextStepMessage: message('problemCopy.recovery.emailDigestEvidenceDowngraded', {}),
    },
  },
  {
    kind: 'email.fetch-stale',
    description: 'Email fetching has not succeeded within its freshness window.',
    recovery: {
      recoveredBy: { kind: 'email.fetch-recovered', dims: [] },
      expireAfterDays: 7,
      nextStep:
        '配置缺失时把 email-accounts.yaml 恢复到安装声明的配置根（该文件不受版本库管理）；没有成功抓取时查 Host 日志里的邮件抓取错误和账户凭据。',
      nextStepMessage: message('problemCopy.recovery.emailFetchStale', {}),
    },
    warnAlertCooldownMs: 0,
  },
  {
    kind: 'email.fetch-completed',
    description: 'One email fetch finished, with per-account counts of listed, skipped, downloaded and deferred mail.',
    successOnly: true,
  },
  {
    kind: 'email.fetch-recovered',
    description: 'Email fetching succeeds again after a stall.',
    recovery: {
      resolvedReceipt: true,
      expireAfterDays: 1,
      nextStep: '邮件抓取已恢复，核对最近一次成功抓取的时间和未摘要的积压邮件。',
      nextStepMessage: message('problemCopy.recovery.emailFetchRecovered', {}),
    },
    warnAlertCooldownMs: 0,
  },
  {
    kind: 'email.gate-failed',
    description: 'The mail gate could not judge an email; its body stays withheld from entry groups.',
    recovery: {
      expireAfterDays: 3,
      nextStep:
        '按 error 判断：额度或登录错误先恢复 Host 的 ChatGPT 登录；结构不合格或超时属于偶发，邮件会在下次抓取后重试，最多三次。闸门判不了的邮件 Soul 只看得到发件人和主题。',
      nextStepMessage: message('problemCopy.recovery.emailGateFailed', {}),
    },
  },
];
