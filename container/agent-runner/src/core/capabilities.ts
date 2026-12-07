import type { CapabilityName } from '@shared/capabilities.js';

export function isCapabilityAvailable(capability: CapabilityName, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NANOCLAW_UNAVAILABLE_CAPABILITIES ?? '';
  return !raw.split(',').some((part) => part.trim() === capability);
}
