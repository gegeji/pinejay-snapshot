import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const BACKUP_FRESHNESS_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'backup.stale',
    description: "A backup target's latest receipt is older than its freshness window.",
    issueSignature: ['target'],
    recovery: {
      recoveredBy: { kind: 'backup.recovered', dims: [{ detail: 'target' }] },
      expireAfterDays: 7,
      nextStep:
        '查看 Mac 上 NANOCLAW_BACKUP_DIR 指定目录的 receipts 子目录里的最新回执和日志，未设置时使用默认备份目录；拉取任务是否仍在 launchd 中启用。',
      nextStepMessage: message('problemCopy.recovery.backupStale', {}),
    },
    warnAlertCooldownMs: 0,
  },
  {
    kind: 'backup.recovered',
    description: 'A backup target has a fresh receipt again.',
    issueSignature: ['target'],
    recovery: {
      resolvedReceipt: true,
      expireAfterDays: 1,
      nextStep: '备份已恢复，核对最新一次运行的时间。',
      nextStepMessage: message('problemCopy.recovery.backupRecovered', {}),
    },
    warnAlertCooldownMs: 0,
  },
];
