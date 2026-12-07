import { channelRuntime, type RuntimeRoutesConfig } from '../../shared/groups-host/runtime-routes.js';

export const CHRONICLE_SCHEDULED_MODEL = 'gpt-6-luna';

export const CHRONICLE_CLAUDE_MODEL = 'claude-sonnet-4-6';

export function chronicleScheduledRuntimeRoutes() {
  return {
    defaultRoute: 'primary',
    routes: {
      primary: { channel: 'codex-oauth' as const, model: CHRONICLE_SCHEDULED_MODEL },
      'claude-session': { channel: 'claude-oauth' as const, model: CHRONICLE_CLAUDE_MODEL },
    },
  };
}

export function chronicleScheduledPrimaryDiffers(routes: RuntimeRoutesConfig | undefined): boolean {
  const primary = routes?.routes.primary;
  return !primary || channelRuntime(primary.channel) !== 'codex' || primary.model !== CHRONICLE_SCHEDULED_MODEL;
}

export function opposingProvider(proposerProvider: string | null): 'codex' | 'claude' | null {
  const normalized = (proposerProvider ?? '').toLowerCase();
  if (normalized === 'codex') return 'claude';
  if (normalized === 'claude') return 'codex';
  return null;
}
