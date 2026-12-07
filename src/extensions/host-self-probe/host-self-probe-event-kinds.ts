import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const HOST_SELF_PROBE_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'observability.accept-probe-failed',
    description: 'A Host listener failed its accept self-probe repeatedly.',
    recovery: {
      recoveredBy: { kind: 'observability.accept-probe-succeeded', dims: [{ detail: 'portName' }, { detail: 'port' }] },
      expireAfterDays: 7,
      nextStep: '主机自探测连续失败；检查 accept 路径是否卡死（fd 耗尽等），可能需要重启主机进程。',
      nextStepMessage: message('problemCopy.recovery.acceptProbeFailed', {}),
    },
  },
  {
    kind: 'observability.accept-probe-succeeded',
    description: 'A Host listener answered its accept self-probe.',
    successOnly: true,
  },
  {
    kind: 'observability.upstream-degraded',
    description: 'An outbound source the panel depends on failed several calls in a row.',
    issueSignature: ['source', 'failureClass'],
    recovery: {
      recoveredBy: { kind: 'observability.upstream-recovered', dims: [{ detail: 'source' }] },
      expireAfterDays: 3,
      nextStep: '检查该来源的可达性、凭据和限额；来源恢复后问题自动解除。',
      nextStepMessage: message('problemCopy.recovery.upstreamDegraded', {}),
    },
  },
  {
    kind: 'observability.upstream-recovered',
    description: 'An outbound source answered again after repeated failures.',
    successOnly: true,
  },
];
