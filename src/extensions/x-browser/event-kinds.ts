import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

const HOUR_MS = 3_600_000;

export const X_BROWSER_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'x-auth.session-expired',
    description: 'The headless browser X login expired; X reads fail until it is resynced.',
    recovery: {
      expireAfterDays: 2,
      nextStep:
        'X 登录已失效：在 Mac 上运行 pnpm exec tsx scripts/x-auth-sync.ts，把 Edge 里的 X 登录重新同步到服务器；Edge 里没有登录 X 时先登录。不需要重启 Host。',
      nextStepMessage: message('problemCopy.recovery.xAuthSessionExpired', {}),
    },
    warnAlertCooldownMs: 12 * HOUR_MS,
  },
];
