import type { ProtocolFamily } from '../../shared/db/api-routing.js';

const PROVIDER_FAMILY: Record<string, ProtocolFamily> = {
  claude: 'anthropic',
  codex: 'openai',
};

export function protocolFamilyForProvider(provider: string | undefined): ProtocolFamily {
  return PROVIDER_FAMILY[(provider || 'codex').toLowerCase()] ?? 'openai';
}
