import { log } from '../log.js';

export type CredentialHealthStatus = 'available' | 'cooling_down' | 'quarantined';

interface CredentialHealthState {
  status: CredentialHealthStatus;
  cooldownUntilMs: number | null;
  lastFailureReason: string | null;
}

export interface CredentialFailureTransition {
  envVar: string;
  previousStatus: CredentialHealthStatus;
  newStatus: CredentialHealthStatus;
  reason: string;
}

export const COOLDOWN_AUTH_TRANSIENT_MS = 60 * 1000;

export const COOLDOWN_RATE_LIMITED_DEFAULT_MS = 5 * 60 * 1000;

export const COOLDOWN_RATE_LIMITED_MAX_MS = 30 * 60 * 1000;

const TERMINAL_AUTH_MARKERS = [
  'invalid_grant',
  'token_revoked',
  'token_invalidated',
  'unauthorized_client',
  'refresh_token_reused',
  'oauth access token has expired',
  'oauth access token has been revoked',
  'oauth token is no longer valid',
] as const;

export function matchTerminalAuthMarker(bodySample: string): string | null {
  const lower = bodySample.toLowerCase();
  for (const marker of TERMINAL_AUTH_MARKERS) {
    if (lower.includes(marker)) return marker;
  }
  return null;
}

export function parseRetryAfterMs(headerValue: string | string[] | undefined): number | null {
  if (headerValue === undefined) return null;
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return null;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const deltaMs = dateMs - Date.now();
    return deltaMs > 0 ? deltaMs : 0;
  }
  return null;
}

export class CredentialPool {
  private readonly health = new Map<string, CredentialHealthState>();
  private cursor = 0;

  constructor(readonly envVars: readonly string[]) {}

  selectAvailable(now: number = Date.now()): string | null {
    const n = this.envVars.length;
    for (let offset = 0; offset < n; offset++) {
      const idx = (this.cursor + offset) % n;
      const envVar = this.envVars[idx];
      if (this.isAvailable(envVar, now)) {
        this.cursor = (idx + 1) % n;
        return envVar;
      }
    }
    return null;
  }

  private isAvailable(envVar: string, now: number): boolean {
    const state = this.health.get(envVar);
    if (!state) return true;
    if (state.status === 'quarantined') return false;
    if (state.status === 'cooling_down') {
      if (state.cooldownUntilMs !== null && now >= state.cooldownUntilMs) {
        this.health.delete(envVar);
        return true;
      }
      return false;
    }
    return true;
  }

  recordFailure(
    envVar: string,
    statusCode: number,
    opts: { bodySample?: string; retryAfterHeader?: string | string[] } = {},
    now: number = Date.now(),
  ): CredentialFailureTransition | null {
    if (statusCode !== 401 && statusCode !== 429) return null;
    const previousStatus = this.health.get(envVar)?.status ?? 'available';
    if (previousStatus === 'quarantined') return null;

    if (statusCode === 401) {
      const marker = opts.bodySample ? matchTerminalAuthMarker(opts.bodySample) : null;
      if (marker) {
        this.health.set(envVar, { status: 'quarantined', cooldownUntilMs: null, lastFailureReason: marker });
        return { envVar, previousStatus, newStatus: 'quarantined', reason: marker };
      }
      this.health.set(envVar, {
        status: 'cooling_down',
        cooldownUntilMs: now + COOLDOWN_AUTH_TRANSIENT_MS,
        lastFailureReason: 'transient_401',
      });
      return { envVar, previousStatus, newStatus: 'cooling_down', reason: 'transient_401' };
    }

    const retryMs = parseRetryAfterMs(opts.retryAfterHeader);
    const cooldownMs =
      retryMs !== null
        ? Math.min(Math.max(retryMs, 0), COOLDOWN_RATE_LIMITED_MAX_MS)
        : COOLDOWN_RATE_LIMITED_DEFAULT_MS;
    this.health.set(envVar, {
      status: 'cooling_down',
      cooldownUntilMs: now + cooldownMs,
      lastFailureReason: 'rate_limited',
    });
    return { envVar, previousStatus, newStatus: 'cooling_down', reason: 'rate_limited' };
  }
}

export function logCredentialTransition(outletId: string, transition: CredentialFailureTransition | null): void {
  if (!transition || transition.previousStatus === transition.newStatus) return;
  if (transition.newStatus === 'quarantined') {
    log.warn('credential-proxy: credential quarantined (terminal auth failure)', {
      outletId,
      envVar: transition.envVar,
      reason: transition.reason,
    });
    return;
  }
  log.warn('credential-proxy: credential entered cooldown', {
    outletId,
    envVar: transition.envVar,
    reason: transition.reason,
  });
}
