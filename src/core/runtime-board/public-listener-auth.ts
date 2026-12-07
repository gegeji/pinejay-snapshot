import { createDashboardAuthGateway, decodeDashboardAuthSecret } from '../../shared/dashboard-auth/gateway.js';
import { FallbackService } from '../../shared/dashboard-auth/fallbacks.js';
import { PasskeyService } from '../../shared/dashboard-auth/passkey.js';
import { log } from '../../shared/log.js';
import type { PublicListenerConfig } from './public-access.js';

export function createPublicBoardListener(config: PublicListenerConfig, authSecret: string) {
  const passkeys = new PasskeyService({ origin: config.origin });
  const fallbacks = new FallbackService({
    origin: config.origin,
    persistentSecret: decodeDashboardAuthSecret(authSecret),
  });
  const methods = () => ({
    passkey: passkeys.hasPasskeys(),
    totp: fallbacks.hasTotp(),
    recovery: fallbacks.hasRecoveryCodes(),
  });
  const gateway = createDashboardAuthGateway({
    authSecret,
    isConfigured: () => Object.values(methods()).some(Boolean),
    methods,
  });
  const fallbackStatus = fallbacks.status();
  log.info('Dashboard public listener sign-in methods', {
    origin: config.origin.origin,
    registered: passkeys.list().length,
    totp: fallbackStatus.totp.enabled,
    recoveryCodes: fallbackStatus.recovery.unused,
    secretEphemeral: gateway.secretEphemeral,
  });
  return { ...config, gateway, passkeys, fallbacks };
}
