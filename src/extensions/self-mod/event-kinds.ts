import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const SELF_MOD_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'self-mod.install-failed',
    description: 'A self-mod package install failed (reserved: no producer yet).',
    recovery: {
      expireAfterDays: 7,
      nextStep: '检查依赖安装错误详情，确认包名/版本/网络可用性。',
      nextStepMessage: message('problemCopy.recovery.installFailed', {}),
    },
  },
  {
    kind: 'self-mod.rebuild-failed',
    description: 'A self-mod image rebuild failed (reserved: no producer yet).',
    recovery: {
      expireAfterDays: 7,
      nextStep: '检查镜像重建错误详情，确认 Dockerfile/Apple Container 构建上下文。',
      nextStepMessage: message('problemCopy.recovery.rebuildFailed', {}),
    },
  },
];
