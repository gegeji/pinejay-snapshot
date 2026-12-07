import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const NMEM_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'nmem.cli-repair-failed',
    description: 'The nMem CLI drift guard could not repair the Host nmem binary.',
    recovery: {
      recoveredBy: { kind: 'nmem.cli-repaired', dims: [{ detail: 'binPath' }] },
      expireAfterDays: 7,
      nextStep: '检查 nmem 容器是否在运行，以及宿主上 nmem 命令行所在目录能否写入。',
      nextStepMessage: message('problemCopy.recovery.nmemCliRepair', {}),
    },
  },
  {
    kind: 'nmem.cli-repaired',
    description: 'The nMem CLI drift guard replaced a Host nmem binary that drifted from the server image.',
    successOnly: true,
  },
];
